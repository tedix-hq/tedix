import { DatabaseSync } from "node:sqlite";
import { getColumns, type Column } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { billingUsageQuarantines } from "../schema-pg/tables/billing";
import {
	siteReconciliationFindings,
	siteReconciliationRuns,
} from "../schema-pg/tables/cms";
import { providerExecutionAttempts } from "../schema-pg/tables/routing";
import { tediCallCosts } from "../schema-pg/tables/tedis";
import { auditEvents } from "../schema/audit-events";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	d1RetentionCutoff,
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	d1RetentionPolicyProblem,
	isD1RetentionExpired,
	listActiveD1RetentionPolicies,
} from "./d1-retention";
import {
	D1_RETENTION_TABLES,
	getD1RetentionTableSpec,
} from "./d1-retention-tables";
import {
	d1RetentionCursor,
	hasD1RetentionExpiredRows,
	readD1RetentionPage,
	readD1RetentionPageWithEnd,
} from "./d1-retention-rows";
import {
	deleteD1RetentionRows,
	filterD1RetentionReferencedRows,
} from "./d1-retention-guards";
import {
	D1RetentionEstimateDeadlineError,
	estimateD1RetentionBacklog,
	recordD1RetentionRun,
} from "./d1-retention-estimate";
import {
	buildD1LogsCopyStatements,
	copyD1RetentionRowsToLogs,
	D1_LOGS_COPY_STATEMENT_BYTES,
	verifyD1LogsCopy,
} from "./d1-retention-copy";

const NOW = new Date("2026-10-21T12:00:00.000Z");
const DAY = 86_400;

/** A migrated core. Foreign keys are off, so each case seeds only what it reads. */
async function coreFixture(
	onQuery?: Parameters<typeof createMigratedPostgres>[0],
) {
	const { db, engine, close } = await createMigratedPostgres(onQuery);
	onTestFinished(close);
	await engine.exec("SET session_replication_role = replica");
	const run = (query: string, params: unknown[] = []) =>
		engine.query(query, params);
	/** Audit rows `ageDays` old, in insertion order. */
	const seedAudit = (ages: number[]) =>
		run(
			`INSERT INTO audit_events(id, organization_id, actor_id, actor_type, action, resource_type, metadata, timestamp)
			SELECT 'audit-' || (n - 1), 'fictional-lighthouse', 'user-ada', 'user', 'mcp.tool.execute', 'mcp_tool',
				jsonb_build_object('n', n - 1), $1::timestamptz - make_interval(days => age)
			FROM unnest($2::int[]) WITH ORDINALITY AS seeded(age, n)`,
			[NOW.toISOString(), `{${ages.join(",")}}`],
		);
	return { db, engine, run, seedAudit };
}

/** A logs database holding `tables` in their SQLite shape. */
function logsFixture(...tables: SQLiteTable[]) {
	const sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl({ foreignKeys: false }, ...tables));
	const d1 = createD1Facade(sqlite);
	return { sqlite, d1, db: createDbQueryClient(d1) };
}

const audit = () => {
	const spec = getD1RetentionTableSpec("audit_events");
	if (!spec) throw new Error("audit_events must be supported");
	return spec;
};

describe("d1 retention policy validation", () => {
	it("probes and skips retained audit actions using both windows", async () => {
		const { db, engine, seedAudit } = await coreFixture();
		await seedAudit([30, 15, 14, 91]);
		await engine.exec(
			"UPDATE audit_events SET action = 'payment.captured' WHERE id IN ('audit-0', 'audit-3')",
		);
		const cutoff = d1RetentionPolicyCutoff(audit(), NOW, { keepDays: 90 });
		expect(await hasD1RetentionExpiredRows(db, audit(), cutoff)).toBe(true);
		expect(await estimateD1RetentionBacklog(db, audit(), cutoff)).toBe(null);
		await engine.exec(
			"DELETE FROM audit_events WHERE id IN ('audit-1', 'audit-3')",
		);
		expect(await hasD1RetentionExpiredRows(db, audit(), cutoff)).toBe(false);
		expect(await estimateD1RetentionBacklog(db, audit(), cutoff)).toBe(0);
	});

	it("refuses unknown tables and raises windows below the floor", () => {
		expect(
			d1RetentionPolicyProblem({
				tableName: "organizations",
				mode: "move_to_logs_db",
				keepDays: 365,
			}),
		).toBe("unsupported_table");
		expect(d1RetentionEffectiveKeepDays(audit(), { keepDays: 7 })).toBe(90);
		expect(
			d1RetentionEffectiveKeepDays(
				getD1RetentionTableSpec("external_agent_attributions")!,
				{ keepDays: 1 },
			),
		).toBe(7);
		expect(getD1RetentionTableSpec("constructor")).toBeNull();
	});

	it("never judges unparsable timestamps expired", () => {
		const runtime = getD1RetentionTableSpec("tedi_runtime_events");
		if (!runtime) throw new Error("runtime spec missing");
		for (const value of [
			"",
			"0000-invalid",
			"2026-00-02",
			"2026-02-30",
			"2026-07-01bad",
			null,
		]) {
			expect(isD1RetentionExpired(runtime, value, "2026-09-21")).toBe(false);
		}
		for (const value of [-Infinity, -1e99, NaN]) {
			expect(isD1RetentionExpired(audit(), value, 100)).toBe(false);
		}
	});
});

describe("d1 retention statements", () => {
	it("has a logs column for every core column it must keep", () => {
		const notCopied = new Set([
			"audit_events.traceId",
			"kernel_runtime_events.assistantReplyJulian",
		]);
		for (const { tableName, core, table } of Object.values(
			D1_RETENTION_TABLES,
		)) {
			const names = (columns: Record<string, Column>) =>
				Object.entries(columns)
					.filter(([key, column]) => key !== "sequence" && !column.generated)
					.map(([key, column]) => [`${tableName}.${key}`, column.name] as const)
					.filter(([key]) => !notCopied.has(key))
					.sort(([a], [b]) => (a < b ? -1 : 1));
			expect(names(getColumns(core))).toEqual(names(getColumns(table)));
		}
	});

	it("can probe every table through an age index", async () => {
		const queries: { query: string; params: unknown[] }[] = [];
		const { db, engine, run } = await coreFixture((query, params) =>
			queries.push({ query, params }),
		);
		await engine.exec("SET enable_seqscan = off");
		for (const tableSpec of Object.values(D1_RETENTION_TABLES)) {
			queries.length = 0;
			const cutoff = d1RetentionCutoff(tableSpec, NOW, tableSpec.minKeepDays);
			expect(await hasD1RetentionExpiredRows(db, tableSpec, cutoff)).toBe(
				false,
			);
			const [probe] = queries.filter(({ query }) => /^select\b/i.test(query));
			const plan = JSON.stringify(
				await run(`EXPLAIN ${probe!.query}`, probe!.params),
			);
			expect(plan, tableSpec.tableName).toMatch(/Index Cond/);
			expect(plan, tableSpec.tableName).not.toMatch(/Seq Scan|Sort/);
		}
	});

	it("finds old rows behind newer rows and rechecks a changing cutoff", async () => {
		const { db, seedAudit } = await coreFixture();
		await seedAudit([1, 90, 2]);
		expect(
			await hasD1RetentionExpiredRows(
				db,
				audit(),
				d1RetentionCutoff(audit(), NOW, 90),
			),
		).toBe(false);
		const later = new Date(NOW.getTime() + DAY * 1000);
		expect(
			await hasD1RetentionExpiredRows(
				db,
				audit(),
				d1RetentionCutoff(audit(), later, 90),
			),
		).toBe(true);
	});

	it("walks and deletes oldest pages, keeping recent rows", async () => {
		const { db, seedAudit } = await coreFixture();
		await seedAudit([
			...Array.from({ length: 10 }, (_, i) => i + 1),
			...Array.from({ length: 610 }, (_, i) => i + 100),
		]);
		const table = audit();
		const cutoff = d1RetentionPolicyCutoff(table, NOW, { keepDays: 90 });
		const first = await readD1RetentionPage(db, table, null, 5000);
		const next = await readD1RetentionPage(
			db,
			table,
			d1RetentionCursor(first.at(-1)!),
		);
		const ids = Array.from({ length: 620 }, (_, i) => `audit-${619 - i}`);
		expect(first.map((row) => row.id)).toEqual(ids.slice(0, 500));
		expect(next.map((row) => row.id)).toEqual(ids.slice(500));

		const rows = [...first, ...next];
		const observation = { deleted: [], remaining: [] };
		await deleteD1RetentionRows(db, table, rows, cutoff, observation);
		expect(observation.deleted.sort()).toEqual(ids.slice(0, 610).sort());
		expect(observation.remaining.sort()).toEqual(ids.slice(610).sort());
	});

	it("ends a page by size and reads the rest on the next one", async () => {
		const { db, run } = await coreFixture();
		const runtime = getD1RetentionTableSpec("tedi_runtime_events")!;
		const large = JSON.stringify({ text: "x".repeat(3 * 1024 * 1024) });
		for (const index of [0, 1, 2])
			await run(
				`INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, kind, runtime_backend, payload, created_at)
				VALUES ($1, 'fictional-lighthouse', 'tedi-1', 'message', 'custom', $2, $3)`,
				[`event-${index}`, large, `2026-07-0${index + 1}T10:00:00.000Z`],
			);
		const cutoff = d1RetentionCutoff(runtime, NOW, 30);
		const first = await readD1RetentionPageWithEnd(db, runtime, null);
		expect(first.rows.map((row) => row.id)).toEqual(["event-0", "event-1"]);
		expect(first.reachedEnd).toBe(false);
		await expect(
			deleteD1RetentionRows(db, runtime, first.rows, cutoff),
		).resolves.toBe(2);
		const last = await readD1RetentionPageWithEnd(
			db,
			runtime,
			d1RetentionCursor(first.rows[1]!),
		);
		expect(last.rows.map((row) => row.id)).toEqual(["event-2"]);
		expect(last.reachedEnd).toBe(true);
	});

	it("keeps a row that changed after it was read", async () => {
		const { db, run, seedAudit } = await coreFixture();
		await seedAudit([100, 100]);
		const cutoff = d1RetentionCutoff(audit(), NOW, 30);
		const rows = await readD1RetentionPage(db, audit(), null);
		await run("UPDATE audit_events SET metadata = $1 WHERE id = 'audit-1'", [
			'{"changed":true}',
		]);
		await deleteD1RetentionRows(db, audit(), rows, cutoff);
		expect(
			(await readD1RetentionPage(db, audit(), null)).map((row) => row.id),
		).toEqual(["audit-1"]);
		await expect(
			deleteD1RetentionRows(
				db,
				audit(),
				[{ ...rows[1]!, __fingerprint: null }],
				cutoff,
			),
		).rejects.toThrow("fingerprint");
	});

	it("starts no backlog probe after the deadline", async () => {
		const { db } = await coreFixture();
		const reads = vi.spyOn(db, "select");
		await expect(
			estimateD1RetentionBacklog(
				db,
				audit(),
				d1RetentionCutoff(audit(), NOW, 90),
				0,
			),
		).rejects.toBeInstanceOf(D1RetentionEstimateDeadlineError);
		expect(reads).not.toHaveBeenCalled();
	});

	it("handles text timestamps in both ISO and SQLite formats", async () => {
		const { db, run } = await coreFixture();
		const rows = [
			"2026-07-01 10:00:00",
			"2026-07-02T10:00:00.000Z",
			"2026-09-20T23:59:59.000Z",
			"2026-09-21 00:00:00",
			"2026-10-20T10:00:00.000Z",
		];
		for (const [index, createdAt] of rows.entries())
			await run(
				`INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, kind, runtime_backend, payload, created_at)
				VALUES ($1, 'fictional-lighthouse', 'tedi-1', 'message', 'custom', '{}', $2)`,
				[`event-${index}`, createdAt],
			);
		const runtime = getD1RetentionTableSpec("tedi_runtime_events");
		if (!runtime) throw new Error("tedi_runtime_events must be supported");
		const cutoff = d1RetentionCutoff(runtime, NOW, 30);
		await expect(
			deleteD1RetentionRows(
				db,
				runtime,
				await readD1RetentionPage(db, runtime, null),
				cutoff,
			),
		).resolves.toBe(3);
	});
});

describe("d1 retention policy rows", () => {
	it("lists active policies only and accumulates run totals", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(
			"DELETE FROM d1_retention_policies; INSERT INTO d1_retention_policies(table_name, mode, keep_days, updated_at) VALUES ('audit_events','dry_run',90,'2026-10-21'), ('tedi_runtime_events','off',30,'2026-10-21')",
		);
		const active = await listActiveD1RetentionPolicies(db);
		expect(active.map((row) => row.tableName)).toEqual(["audit_events"]);
		for (const deleted of [40, 2]) {
			await recordD1RetentionRun(db, {
				tableName: "audit_events",
				ranAt: NOW.toISOString(),
				report: { mode: "dry_run", deletedRows: deleted },
				archivedRows: deleted,
				deletedRows: deleted,
			});
		}
		expect(await listActiveD1RetentionPolicies(db)).toMatchObject([
			{
				archivedRowsTotal: 42,
				deletedRowsTotal: 42,
				lastReport: { mode: "dry_run", deletedRows: 2 },
			},
		]);
	});
});

describe("d1 logs copy statements", () => {
	it("copies a full page across batches without changing ordinary or oversized values", async () => {
		const { db, seedAudit } = await coreFixture();
		const logs = logsFixture(auditEvents);
		await seedAudit(Array.from({ length: 500 }, () => 90));
		const rows = await readD1RetentionPage(db, audit(), null);
		const metadata = [
			'{"a":[1,2]}',
			"1.50",
			"",
			"  ",
			'quote " \\ \n tab\t',
			"Zoë ✓ 🚀",
			null,
		];
		rows.forEach((row, index) => {
			row.metadata = metadata[index % metadata.length]!;
		});
		const oversized = "y".repeat(D1_LOGS_COPY_STATEMENT_BYTES + 10);
		rows[0]!.metadata = oversized;
		for (const row of rows.slice(1, 12)) row.metadata = "z".repeat(200 * 1024);
		const [large, ...packed] = buildD1LogsCopyStatements(audit(), rows);
		expect(logs.db.all(large!.query).getQuery().params).toContain(oversized);
		for (const statement of packed) {
			expect(logs.db.all(statement.query).getQuery().params).toHaveLength(1);
		}

		const batches = vi.spyOn(logs.db, "batch");
		const prepared = vi.spyOn(logs.d1, "prepare");
		const observation = { before: null };
		const copied = await copyD1RetentionRowsToLogs(
			logs.db,
			audit(),
			rows,
			observation,
		);
		expect(batches.mock.calls.length).toBeGreaterThan(1);
		expect(observation.before).toEqual(new Set());
		const reads = prepared.mock.calls
			.map(([query]) => query)
			.filter((query) => /^select\b/i.test(query));
		expect(reads.length).toBeGreaterThan(2);
		for (const query of reads) {
			const params = Array.from(query.matchAll(/\?/g), () => "audit-0");
			expect(params.length).toBeLessThanOrEqual(100);
			const plan = logs.sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...params);
			expect(plan.map(({ detail }) => detail)).toEqual([
				expect.stringMatching(
					/SEARCH audit_events USING (?:COVERING )?INDEX .* \(id=\?\)/,
				),
			]);
		}
		expect(verifyD1LogsCopy(audit(), rows, copied)).toEqual({
			missing: [],
			mismatched: [],
			divergentColumns: {},
		});
	});

	it("flags a logs row that differs in any column", async () => {
		const { db, seedAudit } = await coreFixture();
		await seedAudit(Array.from({ length: 3 }, () => 90));
		const rows = await readD1RetentionPage(db, audit(), null);
		const logs = logsFixture(auditEvents);
		// A logs database that rewrites one value on insert.
		logs.sqlite.exec(
			"CREATE TRIGGER rewrite AFTER INSERT ON audit_events WHEN NEW.id = 'audit-1' BEGIN UPDATE audit_events SET timestamp = timestamp + 1 WHERE id = NEW.id; END;",
		);
		const copied = await copyD1RetentionRowsToLogs(logs.db, audit(), rows);
		expect(verifyD1LogsCopy(audit(), rows, copied)).toEqual({
			missing: [],
			mismatched: ["audit-1"],
			divergentColumns: { "audit-1": ["timestamp"] },
		});
	});
});

describe("external agent attribution retention", () => {
	async function attributions() {
		const { db, run } = await coreFixture();
		const spec = getD1RetentionTableSpec("external_agent_attributions")!;
		const seed = (
			id: string,
			targetType: string,
			metadata = "{}",
			workItemId: string | null = null,
		) =>
			run(
				`INSERT INTO external_agent_attributions
				(id, organization_id, principal_id, session_id, target_type, target_id, role, metadata, work_item_id, occurred_at)
				VALUES ($1, 'org-example', 'principal-example', 'session-example', $2, $3, 'executor', $4, $5, '2026-08-01T10:00:00.000Z')`,
				[id, targetType, `target-${id}`, metadata, workItemId],
			);
		const review = (id: string, executionId: string, org = "org-example") =>
			run(
				`INSERT INTO external_agent_review_evidence
				(id, organization_id, execution_attribution_id, subject_principal_id, subject_session_id,
				 reviewer_principal_type, reviewer_principal_id, target_type, target_id, task_family,
				 repository_key, repository_version, risk_level, environment, outcome, score,
				 review_method, evidence_refs, context_hash, occurred_at, created_at)
				VALUES ($1, $2, $3, 'principal-example', 'session-example', 'user', 'user-example',
				 'mcp_execution', 'target', 'change', 'repo', 'v1', 'low', 'production', 'success', 1,
				 'manual', '["evidence"]', 'hash', '2026-08-02', '2026-08-02')`,
				[id, org, executionId],
			);
		return { db, spec, seed, review };
	}

	it("moves only unreviewed MCP executions and rechecks reviews at deletion", async () => {
		const { db, spec, seed, review } = await attributions();
		await seed("free", "mcp_execution");
		await seed("reviewed", "mcp_execution");
		await seed("commit", "commit");
		await seed("attempt", "work_item_attempt");
		await seed("late-review", "mcp_execution");
		await seed("other-org-review", "mcp_execution");
		await seed("reviewable", "mcp_execution", '{"reputationContext":{}}');
		await seed("work-bound", "mcp_execution", "{}", "work-1");
		await review("review-1", "reviewed");
		// A review in another organization does not pin this row.
		await review("review-2", "other-org-review", "org-other");
		const page = await readD1RetentionPage(db, spec, null);
		const filtered = await filterD1RetentionReferencedRows(
			db,
			spec,
			page,
			"9999-12-31",
		);
		expect(filtered.rows.map((row) => row.id)).toEqual([
			"free",
			"late-review",
			"other-org-review",
		]);
		await review("review-3", "late-review");
		await deleteD1RetentionRows(db, spec, page, "2026-09-01");
		expect(
			(await readD1RetentionPage(db, spec, null)).map((row) => row.id),
		).toEqual([
			"attempt",
			"commit",
			"late-review",
			"reviewable",
			"reviewed",
			"work-bound",
		]);
	});
});

describe("artifact retention references", () => {
	async function artifacts() {
		const { db, engine, run } = await coreFixture();
		const spec = getD1RetentionTableSpec("skill_run_artifacts")!;
		const seed = async (
			id: string,
			status = "completed",
			completedAt: string | null = "2026-09-01",
		) => {
			await run(
				`INSERT INTO skill_runs
				(skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, completed_at)
				VALUES (1, $1, 'org-example', 'skill-example', 'tedi-example', $1, 'production', $2, $3)`,
				[id, status, completedAt],
			);
			await run(
				`INSERT INTO skill_run_artifacts
				(id, run_id, path, content_r2_key, created_at)
				VALUES ($1, $1, 'output.json', $2, '2026-09-01')`,
				[id, `${id}/bodies/${id}`],
			);
		};
		const fact = (id: string, source: string, org = "org-example") =>
			run(
				`INSERT INTO memory_facts (id, organization_id, content, fact_type, source)
				VALUES ($1, $2, 'retained provenance', 'observation', $3)`,
				[id, org, source],
			);
		const evidence = (id: string, org = "org-example") =>
			run(
				`INSERT INTO work_evidence
				(id, work_item_id, org_id, claim_key, kind, uri, submitted_by_type, submitted_by_id, submitted_at)
				VALUES ($1, 'work-example', $2, 'result', 'artifact', $3, 'user', 'user-example', '2026-10-01')`,
				[id, org, `artifact://${id}`],
			);
		return { db, engine, run, spec, seed, fact, evidence };
	}

	it("retains live references and unfinished runs, including memory pinned after filtering", async () => {
		const { engine, db, spec, seed, fact, evidence } = await artifacts();
		for (const id of [
			"run-fact",
			"path-fact",
			"evidence",
			"free",
			"other-org",
			"prefix",
		])
			await seed(id);
		for (const status of ["queued", "running", "paused"])
			await seed(status, status);
		await seed("unfinished", "completed", null);
		await seed("restart");
		await engine.exec(
			"UPDATE skill_runs SET restart_requested_at = '2026-10-01' WHERE id = 'restart'",
		);
		await seed("missing");
		await engine.exec("DELETE FROM skill_runs WHERE id = 'missing'");
		await fact("run-fact", "skill://runs/run-fact");
		await fact("path-fact", "skill://example/runs/path-fact/steps/result.json");
		await fact("prefix", "skill://runs/prefix-other/output.json");
		await fact("other-org", "skill://runs/other-org", "org-other");
		await evidence("evidence");
		await evidence("other-org", "org-other");
		const page = await readD1RetentionPage(db, spec, null);
		const filtered = await filterD1RetentionReferencedRows(
			db,
			spec,
			page,
			"9999-12-31",
		);
		expect(filtered.rows.map((row) => row.id)).toEqual([
			"free",
			"other-org",
			"prefix",
		]);
		await fact("free", "skill://runs/free");
		const observation = { deleted: [], remaining: [] };
		await deleteD1RetentionRows(db, spec, page, "2026-10-01", observation);
		expect(observation.deleted.sort()).toEqual(["other-org", "prefix"]);
	});

	it("pins registry evidence by run and skill URI, including deletion-time references", async () => {
		const { run, db, spec, seed, evidence } = await artifacts();
		const ids = ["registry-run", "registry-uri", "other-org", "unreferenced"];
		for (const id of ids) await seed(id);
		const page = await readD1RetentionPage(db, spec, null);
		for (const id of ids) {
			await run(
				`INSERT INTO tedi_artifacts
				(id, organization_id, tedi_id, run_id, kind, name, uri, created_at)
				VALUES ($1, $2, 'tedi-example', $3, 'file', 'output', $4, '2026-09-01')`,
				[
					`registered-${id}`,
					id === "other-org" ? "org-other" : "org-example",
					id === "registry-uri" ? null : id,
					`skill://example/runs/${id}/output.json`,
				],
			);
			if (id !== "unreferenced") await evidence(`registered-${id}`);
		}
		const filtered = await filterD1RetentionReferencedRows(
			db,
			spec,
			page,
			"9999-12-31",
		);
		expect(filtered.rows.map((row) => row.id)).toEqual([
			"other-org",
			"unreferenced",
		]);
		await evidence("registered-unreferenced");
		const observation = { deleted: [], remaining: [] };
		await deleteD1RetentionRows(db, spec, page, "2026-10-01", observation);
		expect(observation.deleted).toEqual(["other-org"]);
	});

	it("pins registry evidence through its governed producer execution", async () => {
		const { run, db, spec, seed, evidence } = await artifacts();
		for (const id of ["producer", "foreign-producer"]) {
			await seed(id);
			await run(
				`INSERT INTO os_gadget_executions
				(id, organization_id, workspace_id, gadget_id, status, granted_capabilities, policy_decision, run_id, created_by_kind, created_by_id, created_at)
				VALUES ($1, $2, 'workspace-example', 'gadget-example', 'completed', '[]', '{}', $3, 'user', 'user-example', '2026-09-01')`,
				[
					`execution-${id}`,
					id === "producer" ? "org-example" : "org-other",
					id,
				],
			);
			await run(
				`INSERT INTO tedi_artifacts
				(id, organization_id, tedi_id, run_id, producer_execution_id, kind, name, created_at)
				VALUES ($1, 'org-example', 'tedi-example', 'runtime-run', $2, 'file', 'result', '2026-09-01')`,
				[`registered-${id}`, `execution-${id}`],
			);
			await evidence(`registered-${id}`);
		}
		const page = await readD1RetentionPage(db, spec, null);
		expect(
			(
				await filterD1RetentionReferencedRows(db, spec, page, "9999-12-31")
			).rows.map((row) => row.id),
		).toEqual(["foreign-producer"]);
		expect(await deleteD1RetentionRows(db, spec, page, "2026-10-01")).toBe(1);
	});

	it("uses the resolver's stored artifact ID for encoded registry URIs", async () => {
		const { engine, db, spec, seed } = await artifacts();
		await seed("encoded");
		await engine.exec(`INSERT INTO tedi_artifacts
			(id, organization_id, tedi_id, run_id, kind, name, created_at)
			VALUES ('registry/id', 'org-example', 'tedi-example', 'encoded', 'file', 'result', '2026-09-01');
			INSERT INTO work_evidence
			(id, work_item_id, org_id, claim_key, kind, uri, submitted_by_type, submitted_by_id, submitted_at, metadata)
			VALUES ('encoded-evidence', 'work-example', 'org-example', 'result', 'artifact', 'artifact://registry%2Fid', 'user', 'user-example', '2026-10-01', '{"_tedixEvidence":{"artifactId":"registry/id"}}')`);
		const page = await readD1RetentionPage(db, spec, null);
		expect(
			await filterD1RetentionReferencedRows(db, spec, page, "9999-12-31"),
		).toEqual({
			rows: [],
			referencedRows: 1,
		});
		expect(await deleteD1RetentionRows(db, spec, page, "2026-10-01")).toBe(0);
	});

	it("keeps the raw cursor through a fully pinned page", async () => {
		const { db, spec, seed, fact } = await artifacts();
		await seed("a-pinned");
		await seed("z-movable");
		await fact("a-pinned", "skill://runs/a-pinned");
		const page = await readD1RetentionPage(db, spec, null, 1);
		expect(
			await filterD1RetentionReferencedRows(db, spec, page, "9999-12-31"),
		).toEqual({
			rows: [],
			referencedRows: 1,
		});
		expect(
			(await readD1RetentionPage(db, spec, d1RetentionCursor(page[0]!), 1))[0]
				?.id,
		).toBe("z-movable");
	});
});

describe("billing and site history retention", () => {
	const historyLogs = () =>
		logsFixture(
			...[
				"provider_execution_attempts",
				"billing_usage_quarantines",
				"site_reconciliation_runs",
			].map((name) => D1_RETENTION_TABLES[name]!.table),
		);
	async function seed(
		db: DbQueryClient,
		id: string,
		date: string,
		org = "org",
	) {
		await db.insert(providerExecutionAttempts).values({
			id,
			organizationId: org,
			source: "kernel",
			idempotencyKey: id,
			settlementMode: "external",
			provider: "workers-ai",
			requestModel: "@cf/example/model",
			gatewayAccountId: "account",
			gatewayId: "gateway",
			transportKind: "gateway-https",
			apiKind: "workers-ai-chat",
			deploymentScope: "scope",
			authorizedAt: date,
			sendBefore: `${date.slice(0, 10)}T00:10:00Z`,
		});
		await db.insert(billingUsageQuarantines).values({
			id,
			gatewayLogId: id,
			organizationId: org,
			reason: "unpriced_usage",
			sourceSnapshotAt: date,
			createdAt: date,
		});
		await db.insert(siteReconciliationRuns).values({
			id,
			organizationId: org,
			source: "scheduled",
			startedAt: date,
			completedAt: date,
			sitesChecked: 1,
			issueCount: 0,
		});
	}
	async function call(db: DbQueryClient, id: string) {
		await db.insert(tediCallCosts).values({
			id,
			gatewayLogId: id,
			gatewayId: "gateway",
			model: "@cf/example/model",
			snapshotAt: "2026-01-01",
			executionId: id,
		});
	}
	async function finding(
		db: DbQueryClient,
		runId: string,
		resolvedAt: string | null,
	) {
		await db.insert(siteReconciliationFindings).values({
			id: runId,
			runId,
			organizationId: "org",
			siteId: runId,
			siteSlug: "example",
			siteType: "cms",
			code: "missing",
			severity: "error",
			detail: "missing",
			firstDetectedAt: "2026-01-01",
			lastDetectedAt: "2026-01-01",
			resolvedAt,
		});
	}

	it("selects by each age column and preserves references, resolved findings and newest runs per organization", async () => {
		const main = await coreFixture();
		const logs = historyLogs();
		for (const [id, date, org] of [
			["old", "2026-01-01T00:00:00Z", "org"],
			["pinned", "2026-01-01T00:00:00Z", "org"],
			["resolved", "2026-01-01T00:00:00Z", "org"],
			["sole", "2026-01-01T00:00:00Z", "other"],
			["recent", "2026-10-21T00:00:00Z", "org"],
			["boundary", "2026-10-21T00:00:00Z", "org"],
		])
			await seed(main.db, id!, date!, org!);
		await call(main.db, "pinned");
		await finding(main.db, "pinned", null);
		await finding(main.db, "resolved", "2026-02-01");
		for (const name of [
			"provider_execution_attempts",
			"billing_usage_quarantines",
			"site_reconciliation_runs",
		]) {
			const spec = getD1RetentionTableSpec(name)!;
			const cutoff = d1RetentionPolicyCutoff(spec, NOW, { keepDays: 1 });
			await main.run(
				`UPDATE ${name} SET ${spec.timestamp.name}=$1 WHERE id='boundary'`,
				[String(cutoff)],
			);
			const page = await readD1RetentionPage(main.db, spec, null);
			const expired = page.filter((row) =>
				isD1RetentionExpired(spec, row[spec.timestamp.name], cutoff),
			);
			const selected = await filterD1RetentionReferencedRows(
				main.db,
				spec,
				expired,
				cutoff,
			);
			expect(selected.rows.map((row) => row.id)).toEqual(
				name === "site_reconciliation_runs"
					? ["old"]
					: ["old", "resolved", "sole"],
			);
			const copied = await copyD1RetentionRowsToLogs(
				logs.db,
				spec,
				selected.rows,
			);
			expect(verifyD1LogsCopy(spec, selected.rows, copied)).toMatchObject({
				missing: [],
				mismatched: [],
			});
			expect(
				await deleteD1RetentionRows(main.db, spec, selected.rows, cutoff),
			).toBe(selected.rows.length);
		}
		expect(getD1RetentionTableSpec("billing_usage_reservations")).toBeNull();
	});

	it("rechecks newly added references and changed source rows after copying", async () => {
		const main = await coreFixture();
		const logs = historyLogs();
		await seed(main.db, "race", "2026-01-01T00:00:00Z");
		await seed(main.db, "changed", "2026-01-01T00:00:00Z");
		await seed(main.db, "newest", "2026-02-01T00:00:00Z");
		for (const name of [
			"provider_execution_attempts",
			"billing_usage_quarantines",
			"site_reconciliation_runs",
		]) {
			const spec = getD1RetentionTableSpec(name)!;
			const cutoff = d1RetentionPolicyCutoff(spec, NOW, { keepDays: 1 });
			const page = (await readD1RetentionPage(main.db, spec, null)).filter(
				(row) => row.id === "race" || row.id === "changed",
			);
			const selected = await filterD1RetentionReferencedRows(
				main.db,
				spec,
				page,
				cutoff,
			);
			expect(selected.rows).toHaveLength(2);
			await copyD1RetentionRowsToLogs(logs.db, spec, selected.rows);
			if (name === "provider_execution_attempts") {
				await call(main.db, "race");
				await main.engine.exec(
					"UPDATE tedi_call_costs SET gateway_log_id='different'",
				);
			}
			if (name === "billing_usage_quarantines")
				await main.engine.exec(
					"UPDATE tedi_call_costs SET gateway_log_id='race', provider_execution_id=NULL",
				);
			if (name === "site_reconciliation_runs")
				await finding(main.db, "race", "2026-03-01");
			const column =
				name === "provider_execution_attempts"
					? "source"
					: name === "billing_usage_quarantines"
						? "metadata"
						: "sites_checked";
			const value =
				name === "provider_execution_attempts"
					? "changed"
					: name === "billing_usage_quarantines"
						? '{"changed":true}'
						: 2;
			await main.run(`UPDATE ${name} SET ${column}=$1 WHERE id='changed'`, [
				value,
			]);
			expect(
				await deleteD1RetentionRows(main.db, spec, selected.rows, cutoff),
			).toBe(0);
		}
	});
});
