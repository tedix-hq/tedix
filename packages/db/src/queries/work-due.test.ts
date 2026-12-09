import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { workDue, WORK_DUE_KINDS } from "../schema/work-due";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { schemaDdl } from "../test/schema-ddl";
import {
	claimWorkDue,
	releaseWorkDue,
	WORK_DUE_CLAIM_LIMIT_PER_KIND,
} from "./work-due";

const dir = new URL("../../drizzle/", import.meta.url);
const migration = readdirSync(dir).find((name) => name.endsWith("_work_due"))!;

it("backfills every timer kind, claims at its due time, and preserves writer changes across retries", async () => {
	const sqlite = createMigratedSqlite({
		foreignKeys: false,
		beforeMigration: migration,
	});
	// Recorded history, not admissions or requests under test.
	for (const guard of [
		"work_attempt_admission_insert_guard",
		"work_interaction_insert_guard",
		"work_approval_proposal_insert_guard",
	])
		sqlite.exec(`DROP TRIGGER ${guard}`);
	// Other required fields are inert; exercise the migrated schema.
	const insert = (table: string, values: Record<string, string | number>) => {
		const columns = sqlite
			.prepare(
				`SELECT name, type, "notnull" AS required, dflt_value AS fallback, hidden FROM pragma_table_xinfo('${table}')`,
			)
			.all() as {
			name: string;
			type: string;
			required: number;
			fallback: string | null;
			hidden: number;
		}[];
		for (const column of columns) {
			if (
				column.required &&
				column.fallback === null &&
				column.hidden === 0 &&
				!(column.name in values)
			)
				values[column.name] = /INT/i.test(column.type) ? 0 : "fixture";
		}
		const names = Object.keys(values);
		sqlite
			.prepare(
				`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
			)
			.run(...Object.values(values));
	};
	const instant = Date.now();
	const iso = (offset: number) => new Date(instant + offset).toISOString();
	const created = iso(-3 * 86_400_000);
	const at = iso(0);
	insert("tedi_approval_requests", {
		id: "approval",
		org_id: "org",
		status: "pending",
		payload: "{}",
		expires_at: at,
		created_at: created,
	});
	insert("work_approval_proposals", {
		id: "proposal",
		org_id: "org",
		status: "pending",
		approver_type: "tedi",
		proposal: "{}",
		created_at: at,
		expires_at: iso(86_400_000),
	});
	insert("work_approval_proposals", {
		id: "expired-proposal",
		org_id: "org",
		work_item_id: "expired-work",
		status: "pending",
		approver_type: "tedi",
		proposal: "{}",
		created_at: created,
		expires_at: created,
	});
	insert("work_interactions", {
		id: "review",
		org_id: "org",
		project_id: "project",
		target_type: "user",
		kind: "question",
		status: "open",
		created_at: created,
		metadata: "{}",
		version: 1,
	});
	insert("kernel_runtime_runs", {
		id: "delegation",
		organization_id: "org",
		status: "running",
		delegated_tedi_id: "tedi",
		child_run_id: "child",
		created_at: iso(-600_000),
		started_at: iso(-600_000),
		updated_at: iso(-90_000).replace("T", " ").replace("Z", ""),
		metadata: "{}",
	});
	insert("work_items", {
		id: "supervision",
		org_id: "org",
		admission_spec_revision: "test",
		disposition: "accepted",
		executor_type: "external_agent",
		steward_type: "tedi",
		source_session_key: "session",
		created_at: iso(-300_000),
		metadata: '{"source":"tedi.start_agent_run"}',
	});
	insert("tedi_runtime_events", {
		id: "orphan",
		organization_id: "org",
		kind: "run.started",
		run_id: "run",
		created_at: iso(-720_000),
		payload: "{}",
		terminal_seen: 0,
	});
	insert("tedis", { id: "tedi", organization_id: "org" });
	insert("work_attempts", {
		id: "attempt",
		org_id: "org",
		executor_type: "tedi",
		executor_id: "tedi",
		runtime_state: "running",
		expires_at: at,
		metadata: "{}",
	});
	sqlite.exec(readFileSync(new URL(`${migration}/migration.sql`, dir), "utf8"));
	const db = createDbQueryClient(createD1Facade(sqlite));
	expect(await claimWorkDue(db, iso(-1), at)).toEqual([]);
	const lease = iso(300_000);
	const claimed = await claimWorkDue(db, at, lease);
	expect(claimed.map((r) => r.kind).sort()).toEqual(
		WORK_DUE_KINDS.filter(
			(kind) =>
				![
					"lane-stale",
					"outbound-review",
					"stale-delegation",
					"uncontracted-child",
					"repository-observer",
				].includes(kind),
		).sort(),
	);
	expect(await claimWorkDue(db, at, lease)).toEqual([]);
	// Heartbeat moves the lease deadline; a finish for the old timer loses.
	const next = iso(3_600_000);
	sqlite
		.prepare(
			"UPDATE work_attempts SET expires_at=?,version=version+1 WHERE id='attempt'",
		)
		.run(next);
	await releaseWorkDue(db, claimed, iso(120_000));
	expect(
		(await db.select().from(workDue)).find((r) => r.objectId === "attempt")
			?.dueAt,
	).toBe(next);
	const retried = await claimWorkDue(db, lease, iso(600_000));
	expect(retried).toHaveLength(6);
	// A lost handler is eligible again when the claim expires.
	expect(await claimWorkDue(db, iso(599_999), next)).toEqual([]);
	expect(await claimWorkDue(db, iso(600_000), next)).toHaveLength(6);
	sqlite.exec(
		"UPDATE tedi_approval_requests SET status='expired'; UPDATE work_approval_proposals SET status='expired',resolved_at=expires_at,resolution_fence='fence',version=version+1; UPDATE work_interactions SET status='cancelled',cancelled_at=created_at,resolution_fence='fence',version=version+1; UPDATE kernel_runtime_runs SET status='completed'; UPDATE work_items SET disposition='completed'; UPDATE tedi_runtime_events SET terminal_seen=1; UPDATE work_attempts SET runtime_state='expired',outcome='expired',finished_at=expires_at,version=version+1;",
	);
	expect(await db.select().from(workDue)).toEqual([]);
});

it("claims each kind up to its own cap so one kind's backlog cannot starve another", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(workDue));
	const db = createDbQueryClient(createD1Facade(sqlite));
	const insert = sqlite.prepare(
		"INSERT INTO work_due (org_id, kind, object_id, due_at) VALUES ('org', ?, ?, ?)",
	);
	for (let index = 0; index < WORK_DUE_CLAIM_LIMIT_PER_KIND + 10; index++)
		insert.run(
			"interaction-review-dispatch",
			`review-${index}`,
			"2026-12-09T18:00:00.000Z",
		);
	insert.run(
		"delegated-run-deadline-sweep",
		"home-run",
		"2026-12-09T18:30:18.000Z",
	);
	const claimed = await claimWorkDue(
		db,
		"2026-12-09T18:32:11.000Z",
		"2026-12-09T18:37:11.000Z",
	);
	expect(
		claimed.filter((row) => row.kind === "delegated-run-deadline-sweep"),
	).toHaveLength(1);
	expect(
		claimed.filter((row) => row.kind === "interaction-review-dispatch"),
	).toHaveLength(WORK_DUE_CLAIM_LIMIT_PER_KIND);
});
