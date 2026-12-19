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
		const query = `SELECT id FROM tedi_approval_requests
			WHERE org_id='org' AND status='approved' AND action_type='mcp.tool_call'
				AND execution_dismissed_at IS NULL AND execution_status IN ('queued', 'running', 'failed')
				AND expires_at>'2026-11-18'`;
		const attention = sqlite.prepare(query);
		expect(attention.all()).toEqual([{ id: "one" }]);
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
		expect(attention.all()).toEqual([]);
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

it("backfills and synchronizes Postgres approval fields and uses their partial indexes", async () => {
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

		const applyMigrations = async (start: number, end?: number) => {
			for (const { sql } of migrations.slice(start, end)) {
				for (const statement of sql) await fixture.engine.exec(statement);
			}
		};
		await applyMigrations(0, splitIndex);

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
		const { rows: seeded } = await fixture.engine.query<{
			id: string;
			payload: unknown;
		}>(
			`INSERT INTO tedi_approval_requests
				(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at, resolved_at, work_item_id)
			 VALUES
				('pre-populated', 'tedi', 'org', 'mcp.tool_call', 'Pre', $1::jsonb, 'approved',
				 '2026-11-27T00:00:00.000Z', '2026-11-29T00:00:00.000Z', '2026-11-27T01:00:00.000Z', NULL),
				('pre-non-string-wi', 'tedi', 'org', 'custom', 'Non-string workItemId', $2::jsonb, 'pending',
				 '2026-11-27T00:00:00.000Z', '2026-11-29T00:00:00.000Z', NULL, 'stale-wi')
			 RETURNING id, payload`,
			[
				{
					workItemId: "wi-pre",
					consumedAt: "2026-11-27T02:00:00.000Z",
					execution: {
						status: "queued",
						dismissedAt: "2026-11-27T03:00:00.000Z",
					},
					delegatedApproval: { ownerId: "owner-pre" },
				},
				{ workItemId: 12345 },
			],
		);
		expect(
			seeded.find((row) => row.id === "pre-populated")?.payload,
		).toMatchObject({
			workItemId: "wi-pre",
		});
		const readDerivedFields = async (id: string) => {
			const { rows } = await fixture.engine.query(
				`SELECT work_item_id, execution_status, execution_dismissed_at, consumed_at, delegated_owner_id
				 FROM tedi_approval_requests WHERE id = $1`,
				[id],
			);
			return rows[0];
		};
		expect(await readDerivedFields("pre-non-string-wi")).toMatchObject({
			work_item_id: "stale-wi",
		});
		await applyMigrations(splitIndex);
		expect(await readDerivedFields("pre-non-string-wi")).toMatchObject({
			work_item_id: null,
		});
		expect(await readDerivedFields("pre-populated")).toEqual({
			work_item_id: "wi-pre",
			execution_status: "queued",
			execution_dismissed_at: "2026-11-27T03:00:00.000Z",
			consumed_at: "2026-11-27T02:00:00.000Z",
			delegated_owner_id: "owner-pre",
		});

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
		expect(await readDerivedFields("inserted")).toEqual({
			work_item_id: "wi-inserted",
			execution_status: "queued",
			execution_dismissed_at: null,
			consumed_at: "2026-11-28T01:00:00.000Z",
			delegated_owner_id: "owner-inserted",
		});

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
		expect(await readDerivedFields("inserted")).toEqual({
			work_item_id: "wi-updated",
			execution_status: "running",
			execution_dismissed_at: "2026-11-28T03:00:00.000Z",
			consumed_at: "2026-11-28T02:00:00.000Z",
			delegated_owner_id: "owner-updated",
		});

		await fixture.engine.query(
			"UPDATE tedi_approval_requests SET execution_status = 'bogus', work_item_id = 'bogus' WHERE id = 'inserted'",
		);
		expect(await readDerivedFields("inserted")).toMatchObject({
			work_item_id: "wi-updated",
			execution_status: "running",
		});

		await fixture.db
			.update(table)
			.set({ payload: { workItemId: true } })
			.where(eq(table.id, "inserted"));
		expect(await readDerivedFields("inserted")).toEqual({
			work_item_id: null,
			execution_status: null,
			execution_dismissed_at: null,
			consumed_at: null,
			delegated_owner_id: null,
		});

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
