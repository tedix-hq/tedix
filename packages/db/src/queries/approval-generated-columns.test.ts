import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { tediApprovalRequests } from "../schema/approvals";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createPGliteFacade } from "../test/pglite-facade";
import { schemaDdl } from "../test/schema-ddl";

const PG_MIGRATIONS_DIR = fileURLToPath(
	new URL("../../drizzle-pg", import.meta.url),
);

it("indexes approval execution state and recomputes consumption and dismissal", () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(schemaDdl(tediApprovalRequests));
		sqlite.exec("PRAGMA foreign_keys = OFF");
		sqlite.exec(`INSERT INTO tedi_approval_requests
			(id,tedi_id,org_id,action_type,description,payload,status,created_at,expires_at)
			VALUES ('one','tedi','org','mcp.tool_call','Example','{"execution":{"status":"queued"}}','approved','2026-11-18','2026-11-19')`);
		expect(
			sqlite
				.prepare(
					"SELECT execution_status, execution_dismissed_at, consumed_at FROM tedi_approval_requests",
				)
				.get(),
		).toEqual({
			execution_status: "queued",
			execution_dismissed_at: null,
			consumed_at: null,
		});
		const query =
			"SELECT id FROM tedi_approval_requests WHERE org_id='org' AND status='approved' AND action_type='mcp.tool_call' AND execution_dismissed_at IS NULL AND execution_status='queued' AND expires_at>'2026-11-18'";
		expect(
			sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all()
				.map((row) => String(row.detail)),
		).toContainEqual(
			expect.stringContaining(
				"USING INDEX idx_approval_requests_execution_attention",
			),
		);
		sqlite.exec(
			`UPDATE tedi_approval_requests SET payload=json_set(payload,'$.execution.status','running','$.consumedAt','2026-11-18','$.execution.dismissedAt','2026-11-18')`,
		);
		expect(sqlite.prepare(query).all()).toEqual([]);
		expect(
			sqlite
				.prepare(
					"SELECT execution_status, execution_dismissed_at, consumed_at FROM tedi_approval_requests",
				)
				.get(),
		).toEqual({
			execution_status: "running",
			execution_dismissed_at: "2026-11-18",
			consumed_at: "2026-11-18",
		});
	} finally {
		sqlite.close();
	}
});

it("backfills and synchronizes all five approval derived fields and three partial indexes on offline PGlite", async () => {
	const fixture = await createPGliteFacade();
	try {
		const migrations = readMigrationFiles({
			migrationsFolder: PG_MIGRATIONS_DIR,
		});
		const splitIndex = migrations.findIndex((migration) =>
			migration.sql.some((statement) =>
				statement.includes("tedi_approval_requests_00_sync_payload_fields"),
			),
		);
		expect(splitIndex).toBeGreaterThan(0);

		for (const migration of migrations.slice(0, splitIndex)) {
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		}

		await fixture.db
			.insert(coreTable(fixture.db, organizations))
			.values({ id: "org", name: "Org", slug: "org" });
		await fixture.db.insert(coreTable(fixture.db, tedis)).values({
			id: "tedi",
			organizationId: "org",
			name: "Tedi",
			slug: "tedi",
			scope: "organization",
		});

		// Seed pre-existing rows before the trigger/backfill migration runs.
		await fixture.engine.query(
			`INSERT INTO tedi_approval_requests
				(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at, resolved_at)
			 VALUES
				('pre-populated', 'tedi', 'org', 'mcp.tool_call', 'Pre', $1::jsonb, 'approved', '2026-11-27T00:00:00.000Z', '2026-11-29T00:00:00.000Z', '2026-11-27T01:00:00.000Z'),
				('pre-non-string-wi', 'tedi', 'org', 'custom', 'Non-string workItemId', $2::jsonb, 'pending', '2026-11-27T00:00:00.000Z', '2026-11-29T00:00:00.000Z', NULL)`,
			[
				JSON.stringify({
					workItemId: "wi-pre",
					consumedAt: "2026-11-27T02:00:00.000Z",
					execution: {
						status: "queued",
						dismissedAt: "2026-11-27T03:00:00.000Z",
					},
					delegatedApproval: { ownerId: "owner-pre" },
				}),
				JSON.stringify({ workItemId: 12345 }),
			],
		);
		await fixture.engine.query(
			"UPDATE tedi_approval_requests SET work_item_id = 'stale-wi' WHERE id = 'pre-non-string-wi'",
		);

		// Confirm pre-migration rows had NULL / stale derived values.
		const before = (
			await fixture.engine.query(
				"SELECT id, work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id FROM tedi_approval_requests ORDER BY id",
			)
		).rows;
		expect(before).toEqual([
			{
				id: "pre-non-string-wi",
				work_item_id: "stale-wi",
				execution_status: null,
				execution_dismissed_at: null,
				consumed_at: null,
				delegated_owner_id: null,
			},
			{
				id: "pre-populated",
				work_item_id: null,
				execution_status: null,
				execution_dismissed_at: null,
				consumed_at: null,
				delegated_owner_id: null,
			},
		]);

		// Apply the approval fields + partial indexes migration (and any later migrations).
		for (const migration of migrations.slice(splitIndex)) {
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		}

		// Verify backfill populated all 5 fields and cleared non-string workItemId.
		const afterBackfill = (
			await fixture.engine.query(
				"SELECT id, work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id FROM tedi_approval_requests ORDER BY id",
			)
		).rows;
		expect(afterBackfill).toEqual([
			{
				id: "pre-non-string-wi",
				work_item_id: null,
				execution_status: null,
				execution_dismissed_at: null,
				consumed_at: null,
				delegated_owner_id: null,
			},
			{
				id: "pre-populated",
				work_item_id: "wi-pre",
				execution_status: "queued",
				execution_dismissed_at: "2026-11-27T03:00:00.000Z",
				consumed_at: "2026-11-27T02:00:00.000Z",
				delegated_owner_id: "owner-pre",
			},
		]);

		// Verify payload INSERT parity through Drizzle coreTable.
		const table = coreTable(fixture.db, tediApprovalRequests);
		await fixture.db.insert(table).values({
			id: "inserted",
			tediId: "tedi",
			orgId: "org",
			actionType: "mcp.tool_call",
			description: "Inserted",
			status: "approved",
			createdAt: "2026-11-28T00:00:00.000Z",
			expiresAt: "2026-11-30T00:00:00.000Z",
			payload: {
				workItemId: "wi-inserted",
				consumedAt: "2026-11-28T01:00:00.000Z",
				execution: { status: "queued" },
				delegatedApproval: { ownerId: "owner-inserted" },
			},
		});
		const insertedRow = (
			await fixture.engine.query(
				"SELECT work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id FROM tedi_approval_requests WHERE id = 'inserted'",
			)
		).rows[0];
		expect(insertedRow).toEqual({
			work_item_id: "wi-inserted",
			execution_status: "queued",
			execution_dismissed_at: null,
			consumed_at: "2026-11-28T01:00:00.000Z",
			delegated_owner_id: "owner-inserted",
		});

		// Verify payload UPDATE parity: update values, clear fields, and guard against direct derived-column drift.
		await fixture.db
			.update(table)
			.set({
				payload: {
					workItemId: "wi-updated",
					consumedAt: "2026-11-28T02:00:00.000Z",
					execution: {
						status: "running",
						dismissedAt: "2026-11-28T03:00:00.000Z",
					},
					delegatedApproval: { ownerId: "owner-updated" },
				},
			})
			.where(eq(table.id, "inserted"));
		expect(
			(
				await fixture.engine.query(
					"SELECT work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id FROM tedi_approval_requests WHERE id = 'inserted'",
				)
			).rows[0],
		).toEqual({
			work_item_id: "wi-updated",
			execution_status: "running",
			execution_dismissed_at: "2026-11-28T03:00:00.000Z",
			consumed_at: "2026-11-28T02:00:00.000Z",
			delegated_owner_id: "owner-updated",
		});

		await fixture.engine.query(
			"UPDATE tedi_approval_requests SET execution_status = 'bogus', work_item_id = 'bogus' WHERE id = 'inserted'",
		);
		expect(
			(
				await fixture.engine.query(
					"SELECT work_item_id, execution_status FROM tedi_approval_requests WHERE id = 'inserted'",
				)
			).rows[0],
		).toEqual({
			work_item_id: "wi-updated",
			execution_status: "running",
		});

		await fixture.db
			.update(table)
			.set({ payload: { workItemId: true } })
			.where(eq(table.id, "inserted"));
		expect(
			(
				await fixture.engine.query(
					"SELECT work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id FROM tedi_approval_requests WHERE id = 'inserted'",
				)
			).rows[0],
		).toEqual({
			work_item_id: null,
			execution_status: null,
			execution_dismissed_at: null,
			consumed_at: null,
			delegated_owner_id: null,
		});

		// Verify all three partial indexes exist with matching definitions and can serve their predicates.
		const indexes = (
			await fixture.engine.query<{ indexname: string; indexdef: string }>(
				`SELECT indexname, indexdef FROM pg_indexes
				 WHERE tablename = 'tedi_approval_requests'
				   AND indexname IN (
				     'idx_approval_requests_delegated_owner',
				     'idx_approval_requests_pending_expiry',
				     'idx_approval_requests_open_execution'
				   )
				 ORDER BY indexname`,
			)
		).rows;
		expect(indexes.map((row) => row.indexname)).toEqual([
			"idx_approval_requests_delegated_owner",
			"idx_approval_requests_open_execution",
			"idx_approval_requests_pending_expiry",
		]);
		expect(indexes[0]?.indexdef).toContain(
			"WHERE (delegated_owner_id IS NOT NULL)",
		);
		expect(indexes[1]?.indexdef).toContain(
			"WHERE ((status = 'approved'::text)",
		);
		expect(indexes[1]?.indexdef).toContain(
			"(action_type = 'mcp.tool_call'::text)",
		);
		expect(indexes[1]?.indexdef).toContain("(execution_dismissed_at IS NULL)");
		expect(indexes[2]?.indexdef).toContain("WHERE (status = 'pending'::text)");

		await fixture.engine.exec("SET enable_seqscan = off");
		const explainPlan = async (query: string) =>
			(
				await fixture.engine.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`)
			).rows
				.map((row) => row["QUERY PLAN"])
				.join("\n");

		expect(
			await explainPlan(
				"SELECT id FROM tedi_approval_requests WHERE org_id = 'org' AND delegated_owner_id = 'owner-pre' ORDER BY resolved_at",
			),
		).toContain("idx_approval_requests_delegated_owner");
		expect(
			await explainPlan(
				"SELECT id FROM tedi_approval_requests WHERE status = 'pending' AND expires_at < '2026-11-30T00:00:00.000Z'",
			),
		).toContain("idx_approval_requests_pending_expiry");
		expect(
			await explainPlan(
				"SELECT id FROM tedi_approval_requests WHERE status = 'approved' AND action_type = 'mcp.tool_call' AND execution_status IN ('queued', 'running', 'failed') AND execution_dismissed_at IS NULL AND expires_at > '2026-11-28T00:00:00.000Z'",
			),
		).toContain("idx_approval_requests_open_execution");
	} finally {
		await fixture.close();
	}
}, 30000);
