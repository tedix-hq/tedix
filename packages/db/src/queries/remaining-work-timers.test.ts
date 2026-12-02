import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { claimWorkDue, releaseWorkDue } from "./work-due";
import { recordStaleLanes } from "./work-items/lane-lifecycle";

const MIGRATION = "20261125213240_remaining_work_timers";
const instant = Date.parse("2026-11-25T20:00:00.000Z");
const at = (minutes: number) =>
	new Date(instant + minutes * 60_000).toISOString();
const item = (id: string, values: Record<string, string> = {}) => {
	const row: Record<string, string> = {
		id,
		org_id: "orchard",
		title: id,
		created_at: at(-60),
		disposition: "accepted",
		metadata: "{}",
		admission_spec_revision: "test",
		...values,
	};
	return `INSERT INTO work_items (${Object.keys(row).join(",")}) VALUES (${Object.values(
		row,
	)
		.map((value) => `'${value}'`)
		.join(",")});`;
};
const attempt = (values: Record<string, string | number>) => {
	const row: Record<string, string | number> = {
		org_id: "orchard",
		executor_type: "tedi",
		executor_id: "worker",
		attempt_number: 1,
		started_at: at(-60),
		heartbeat_at: at(-60),
		metadata: "{}",
		...values,
	};
	return `INSERT INTO work_attempts (${Object.keys(row).join(",")}) VALUES (${Object.values(
		row,
	)
		.map((value) => (typeof value === "number" ? value : `'${value}'`))
		.join(",")});`;
};
/** Rows that exist before the migration runs, for its backfill to time.
 * The Attempts are recorded history, so the admission guard is set aside
 * while they are written; a later migration restores it. */
const BEFORE = `DROP TRIGGER work_attempt_admission_insert_guard;
INSERT INTO organizations (id, name, slug, metadata) VALUES ('orchard', 'Orchard', 'orchard', '{}');
INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('agent','orchard','agent','Agent','active','api_key','key','user','person');
INSERT INTO external_agent_sessions (id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('session','orchard','agent','codex:lane','codex','1','openai','m','1','attested','active','${at(-60)}','${at(-60)}');
${item("lane")}
${attempt({ id: "lane-attempt", work_item_id: "lane", executor_type: "external_agent", executor_id: "agent", executor_session_id: "session", external_session_key: "codex:lane", runtime_state: "running", heartbeat_at: at(0), expires_at: at(10), metadata: '{"lane":true}' })}
${item("draft", { work_kind: "outbound", metadata: JSON.stringify({ outbound: { status: "reviewing", reviewRequestedAt: at(0) } }) })}
${item("delegation", { provenance: '{"source":"kernelRuntime.directDelegation"}', updated_at: at(-8 * 1440) })}
${attempt({ id: "failed", work_item_id: "delegation", runtime_state: "failed", outcome: "failed", finished_at: at(-8 * 1440) })}
${item("child", { metadata: '{"childDelegation":{"rootId":"root"}}' })}
${item("ship", { deadline: at(10), metadata: '{"repositoryObserver":1,"event":{"kind":"ship_red"}}' })}
${item("push", { created_at: at(0), metadata: '{"repositoryObserver":1,"event":{"kind":"push"}}' })}
CREATE TRIGGER work_attempt_admission_insert_guard BEFORE INSERT ON work_attempts WHEN 0 BEGIN SELECT 1; END;`;

it("backfills maintenance timers and replaces claims when heartbeat, policy, retry or allocation changes", async () => {
	const sqlite: DatabaseSync = createMigratedSqlite({
		foreignKeys: false,
		transformMigration: (sql, name) =>
			name === MIGRATION ? `${BEFORE}\n${sql}` : sql,
	});
	// The retry below is history too, not an admission under test.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const due = (kind: string, id: string) =>
		sqlite
			.prepare(
				"SELECT due_at FROM work_due WHERE org_id='orchard' AND kind=? AND object_id=?",
			)
			.get(kind, id)?.due_at;
	expect(due("lane-stale", "lane-attempt")).toBe(at(5));
	expect(due("outbound-review", "draft")).toBe(at(30));
	expect(due("stale-delegation", "delegation")).toBe(at(-1440));
	expect(due("uncontracted-child", "child")).toBeTypeOf("string");
	expect(due("repository-observer", "ship")).toBe(at(10));
	expect(due("repository-observer", "push")).toBe(at(1440));
	const db = createDbQueryClient(createD1Facade(sqlite));
	expect(
		(await claimWorkDue(db, at(4), at(20))).some(
			(row) => row.kind === "lane-stale",
		),
	).toBe(false);
	const claimed = await claimWorkDue(db, at(5), at(20));
	expect(claimed.map((row) => row.objectId)).toEqual(["lane-attempt"]);
	// Heartbeat extends a timer while the old claim is in flight.
	sqlite
		.prepare(
			"UPDATE work_attempts SET heartbeat_at=?,expires_at=?,version=version+1 WHERE id='lane-attempt'",
		)
		.run(at(5), at(15));
	await releaseWorkDue(db, claimed, at(7), true);
	expect(due("lane-stale", "lane-attempt")).toBe(at(10));
	// A tenant changes its timeout without editing the draft.
	sqlite.exec(
		`UPDATE organizations SET metadata='{"outboundReview":{"reviewTimeoutMinutes":60}}' WHERE id='orchard'`,
	);
	expect(due("outbound-review", "draft")).toBe(at(60));
	sqlite.exec(
		`UPDATE work_items SET metadata='{"outbound":{"status":"waiting_on_you"}}' WHERE id='draft'`,
	);
	expect(due("outbound-review", "draft")).toBeUndefined();
	// A Work edit and then an admitted retry both move retirement out of reach.
	sqlite
		.prepare("UPDATE work_items SET updated_at=? WHERE id='delegation'")
		.run(at(0));
	expect(due("stale-delegation", "delegation")).toBe(at(7 * 1440));
	sqlite.exec(
		attempt({
			id: "retry",
			work_item_id: "delegation",
			runtime_state: "running",
			attempt_number: 2,
		}),
	);
	expect(due("stale-delegation", "delegation")).toBeUndefined();
	// The allocation follows child creation in the same batch.
	sqlite.exec(
		`INSERT INTO work_events (id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at,payload) VALUES ('child','orchard','child','work.created','system','test','${at(0)}','{"taskContract":{}}')`,
	);
	expect(due("uncontracted-child", "child")).toBeUndefined();
	sqlite
		.prepare(
			"UPDATE work_items SET metadata=json_set(metadata,'$.observerRetryAt',?) WHERE id='ship'",
		)
		.run(at(20));
	expect(due("repository-observer", "ship")).toBe(at(20));
	sqlite.exec(
		"UPDATE work_items SET disposition='cancelled' WHERE id IN ('ship','push')",
	);
	expect(due("repository-observer", "ship")).toBeUndefined();
	expect(due("repository-observer", "push")).toBeUndefined();
	// Timer precision and eligibility must agree at an exact scheduled boundary.
	sqlite.exec(
		"UPDATE work_attempts SET heartbeat_at='2026-11-25T21:57:29.993Z',expires_at='2026-11-25T22:02:30.007Z',version=version+1 WHERE id='lane-attempt'",
	);
	expect(due("lane-stale", "lane-attempt")).toBe("2026-11-25T22:00:00.000Z");
	expect(
		await recordStaleLanes(db, "2026-11-25T22:00:00.000Z", {
			orgId: "orchard",
			ids: ["lane-attempt"],
		}),
	).toBe(1);
});
