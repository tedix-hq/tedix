import type { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { notifyStoppedLanes } from "./lane-lifecycle";

const ORG = "org-example";
const OTHER_ORG = "org-other";
const AT = "2026-10-17T12:00:00.000Z";
const LATER = "2026-10-17T12:10:00.000Z";

type Statistics = "none" | "production-sized";

function fixture(statistics?: Statistics) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	// Admission fencing is not under test; these fixtures only need Attempts.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const item = sqlite.prepare(
		"INSERT INTO work_items (id, org_id, title, disposition, admission_spec_revision, created_at, updated_at) VALUES (?, ?, 'Example', ?, 'spec-example', ?, ?)",
	);
	const principal = sqlite.prepare(
		"INSERT INTO external_agent_principals (id, organization_id, key, display_name, status, credential_binding_type, credential_binding_id, created_by_type, created_by_id, created_at, updated_at) VALUES (?, ?, ?, 'Worker', ?, 'owner_user', ?, 'user', 'user-example', ?, ?)",
	);
	const attempt = sqlite.prepare(
		"INSERT INTO work_attempts (id, org_id, work_item_id, attempt_number, executor_type, executor_id, executor_session_id, runtime_state, outcome, started_at, heartbeat_at, expires_at, finished_at, metadata) VALUES (?, ?, ?, ?, 'external_agent', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const event = sqlite.prepare(
		"INSERT INTO work_events (id, org_id, work_item_id, attempt_id, event_type, actor_type, actor_id, payload, occurred_at) VALUES (?, ?, ?, ?, ?, 'system', 'tedix', ?, ?)",
	);
	const notice = sqlite.prepare(
		"INSERT INTO work_interactions (id, org_id, work_item_id, kind, subject, prompt, creator_type, creator_id, target_type, target_id, created_at) VALUES (?, ?, ?, 'coordination', 'Lane failed', 'Example', 'system', 'tedix', 'external_agent', ?, ?)",
	);
	// Principal ids are unique across organizations.
	const agentOf = (org: string) => (org === ORG ? "agent" : "other-agent");
	for (let i = 0; i < (statistics ? 300 : 1); i++)
		for (const org of [ORG, OTHER_ORG])
			principal.run(
				`${agentOf(org)}-${i}`,
				org,
				`agent-${i}`,
				"active",
				`user-${i}`,
				AT,
				AT,
			);
	principal.run("agent-away", ORG, "agent-away", "suspended", "away", AT, AT);

	/** One Work Item with one stopped Attempt and the event that records it. */
	const lane = (
		id: string,
		row: {
			org?: string;
			kind?: "expired" | "stale";
			lane?: boolean;
			disposition?: string;
			agent?: string;
			noticed?: boolean;
			superseded?: boolean;
		} = {},
	) => {
		const org = row.org ?? ORG;
		const agent = row.agent ?? `${agentOf(org)}-0`;
		const expired = (row.kind ?? "expired") === "expired";
		item.run(`item-${id}`, org, row.disposition ?? "accepted", AT, AT);
		attempt.run(
			`attempt-${id}`,
			org,
			`item-${id}`,
			1,
			agent,
			`session-${id}`,
			expired ? "expired" : "running",
			expired ? "expired" : null,
			AT,
			AT,
			AT,
			expired ? AT : null,
			JSON.stringify(row.lane === false ? {} : { lane: true }),
		);
		if (row.superseded)
			attempt.run(
				`attempt-${id}-next`,
				org,
				`item-${id}`,
				2,
				agent,
				`session-${id}-next`,
				"finished",
				"succeeded",
				AT,
				AT,
				AT,
				AT,
				JSON.stringify({ lane: true }),
			);
		event.run(
			`event-${id}`,
			org,
			`item-${id}`,
			`attempt-${id}`,
			expired ? "attempt.expired" : "lane.stale",
			JSON.stringify(expired ? { outcome: "expired" } : { heartbeatAt: AT }),
			AT,
		);
		if (row.noticed) notice.run(`event-${id}`, org, `item-${id}`, agent, AT);
	};

	// Only the plan check needs a ledger dominated by ineligible history.
	if (statistics) {
		for (let i = 0; i < 900; i++)
			lane(`noticed-${i}`, {
				org: i % 4 ? ORG : OTHER_ORG,
				kind: i % 3 ? "expired" : "stale",
				noticed: true,
			});
		for (let i = 0; i < 300; i++) lane(`not-a-lane-${i}`, { lane: false });
		for (let i = 0; i < 100; i++) lane(`superseded-${i}`, { superseded: true });
		for (let i = 0; i < 50; i++)
			lane(`closed-${i}`, { disposition: i % 2 ? "completed" : "cancelled" });
		const noise = sqlite.prepare(
			"INSERT INTO work_events (id, org_id, work_item_id, attempt_id, event_type, actor_type, actor_id, payload, occurred_at) VALUES (?, ?, 'item-noticed-0', 'attempt-noticed-0', 'comment', 'system', 'tedix', '{}', ?)",
		);
		for (let i = 0; i < 2000; i++) noise.run(`noise-${i}`, OTHER_ORG, AT);
	}

	// The main database in November 2026: about a thousand stopped-lane
	// events among hundreds of thousands, tens of thousands of Attempts.
	if (statistics === "production-sized")
		sqlite.exec(`ANALYZE;
			DELETE FROM sqlite_stat1 WHERE tbl IN ('work_events','work_attempts','work_items','work_interactions','external_agent_principals');
			INSERT INTO sqlite_stat1(tbl,idx,stat) VALUES
				('work_events','idx_work_events_stopped_lane_sequence','1500 1'),
				('work_events','idx_work_events_personal_outcome_sequence','200 1'),
				('work_events','idx_work_events_item','300000 6 1'),
				('work_attempts','uniq_work_attempt_number','80000 800 2 1'),
				('work_attempts','idx_work_attempt_org_started','80000 800 1'),
				('work_items','uniq_work_items_org_id','50000 500 1'),
				('work_items','idx_work_items_org_disposition','50000 500 70'),
				('work_interactions','idx_work_interactions_org_status','40000 400 100'),
				('external_agent_principals','idx_external_agent_principal_status','600 6 3');
			ANALYZE sqlite_schema;`);

	const statements: string[] = [];
	let noticeFailure: Error | undefined;
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare(query) {
				statements.push(query);
				if (noticeFailure && isNotice(query)) {
					const failure = noticeFailure;
					noticeFailure = undefined;
					throw failure;
				}
			},
		}),
	);
	return {
		sqlite,
		db,
		lane,
		statements,
		failNextNotice: (failure: Error) => {
			noticeFailure = failure;
		},
		noticed: () =>
			sqlite
				.prepare("SELECT id FROM work_interactions ORDER BY rowid")
				.all()
				.map((row) => row.id),
		checkpoint: () =>
			(
				sqlite
					.prepare(
						"SELECT through FROM platform_cron_checkpoints WHERE schedule_id = 'stopped-lane-notices'",
					)
					.get() as { through: string } | undefined
			)?.through ?? null,
	};
}

const explain = (sqlite: DatabaseSync, query: string) =>
	sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
		.map((row) => String(row.detail));

/** The read that chooses which stopped-lane events to notice. */
const isChoice = (query: string) => query.includes("repair_target_type");
const isNotice = (query: string) => query.includes('into "work_interactions"');

it("notices eligible stops across organizations and skips an idle tick", async () => {
	const { db, sqlite, lane, noticed, statements } = fixture();
	lane("noticed-old", { noticed: true });
	lane("expired");
	lane("stale-other-org", { org: OTHER_ORG, kind: "stale" });
	lane("not-a-lane", { lane: false });
	lane("superseded", { superseded: true });
	lane("closed", { disposition: "completed" });
	expect(await notifyStoppedLanes(db, LATER)).toBe(2);
	expect(noticed()).toEqual([
		"event-noticed-old",
		"event-expired",
		"event-stale-other-org",
	]);
	expect(
		sqlite
			.prepare("SELECT org_id FROM work_interactions WHERE id = ?")
			.get("event-stale-other-org"),
	).toEqual({ org_id: OTHER_ORG });

	statements.length = 0;
	expect(await notifyStoppedLanes(db, LATER)).toBe(0);
	expect(statements.some(isChoice)).toBe(false);
});

it.each<Statistics>(["none", "production-sized"])(
	"seeks new events and looks up notices by event id (%s statistics)",
	async (statistics) => {
		const { db, sqlite, lane, statements } = fixture(statistics);
		await notifyStoppedLanes(db, LATER);
		lane("planned");
		statements.length = 0;
		await notifyStoppedLanes(db, LATER);
		const choice = explain(sqlite, statements.find(isChoice)!);
		expect(choice[0]).toBe(
			"SEARCH work_events USING INDEX idx_work_events_stopped_lane_sequence (sequence>?)",
		);
		const newest = statements.find((query) =>
			query.startsWith('select "sequence" from "work_events"'),
		);
		// The plan alone cannot distinguish a bounded reverse read from a full index walk.
		expect(newest).toMatch(/\bdesc limit \?$/);
		expect(explain(sqlite, newest!)).toEqual([
			expect.stringMatching(
				/^SCAN work_events USING (?:COVERING )?INDEX idx_work_events_stopped_lane_sequence$/,
			),
		]);
		// Each notice finds its event by the event's unique id.
		const notice = explain(sqlite, statements.find(isNotice)!);
		expect(notice.filter((line) => line.includes(" work_events "))).toEqual([
			"SEARCH work_events USING INDEX sqlite_autoindex_work_events_1 (id=?)",
		]);
		for (const plan of [choice, notice]) {
			expect(plan.join("\n")).not.toMatch(
				/SCAN (?:work_events|work_attempts|work_items|external_agent_principals)\b/,
			);
		}
	},
);

it("drains more than one page of new stops in order", async () => {
	const { db, lane, noticed } = fixture();
	lane("old");
	await notifyStoppedLanes(db, LATER);
	const burst = Array.from({ length: 150 }, (_, i) => `burst-${i}`);
	for (const id of burst) lane(id);
	const expected = ["event-old", ...burst.map((id) => `event-${id}`)];

	await notifyStoppedLanes(db, LATER);
	expect(noticed()).toEqual(expected.slice(0, 101));
	await notifyStoppedLanes(db, LATER);
	expect(noticed()).toEqual(expected);
});

it("retries a stop when a tick dies before writing its notice", async () => {
	const { db, lane, noticed, failNextNotice } = fixture();
	lane("retry");
	const failure = new Error("tick died before its notice was written");
	failNextNotice(failure);
	await expect(notifyStoppedLanes(db, LATER)).rejects.toHaveProperty(
		"cause",
		failure,
	);
	await notifyStoppedLanes(db, LATER);
	expect(noticed()).toEqual(["event-retry"]);
});

it("replays old stops made eligible by reactivation or reopening", async () => {
	const { db, sqlite, lane, noticed, checkpoint } = fixture();
	lane("closed", { disposition: "cancelled" });
	lane("away", { agent: "agent-away", kind: "stale" });
	await notifyStoppedLanes(db, LATER);
	sqlite.exec(
		`UPDATE external_agent_principals SET status = 'active' WHERE id = 'agent-away';
		 UPDATE work_items SET disposition = 'accepted' WHERE id = 'item-closed';`,
	);
	lane("new");
	await notifyStoppedLanes(db, LATER);
	expect(noticed()).toEqual(["event-new"]);
	const advanced = checkpoint();
	await notifyStoppedLanes(db, LATER, { wholeLedger: true });
	expect(noticed()).toEqual(["event-new", "event-closed", "event-away"]);
	expect(checkpoint()).toBe(advanced);
});
