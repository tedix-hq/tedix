import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { notifyStoppedLanes } from "./lane-stop-notices";

const ORG = "org-example";
const OTHER_ORG = "org-other";
const AT = "2026-10-17T12:00:00.000Z";
const LATER = "2026-10-17T12:10:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Table shapes only: admission fencing is not under test.
	await engine.exec("SET session_replication_role = replica");
	// Principal ids are unique across organizations.
	const agentOf = (org: string) => (org === ORG ? "agent" : "other-agent");
	const principal = (id: string, org: string, status = "active") =>
		engine.query(
			"INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ($1,$2,$1,'Worker',$3,'owner_user',$1,'user','user-example')",
			[id, org, status],
		);
	await principal(agentOf(ORG), ORG);
	await principal(agentOf(OTHER_ORG), OTHER_ORG);
	await principal("agent-away", ORG, "suspended");

	/** One Work Item with one stopped Attempt and the event that records it. */
	const lane = async (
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
		const agent = row.agent ?? agentOf(org);
		const expired = (row.kind ?? "expired") === "expired";
		await engine.query(
			"INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at,updated_at) VALUES ($1,$2,'Example',$3,'spec-example',$4,$4)",
			[`item-${id}`, org, row.disposition ?? "accepted", AT],
		);
		const attempt = (
			attemptId: string,
			number: number,
			state: string,
			outcome: string | null,
			finishedAt: string | null,
			metadata: object,
		) =>
			engine.query(
				"INSERT INTO work_attempts (id,org_id,work_item_id,attempt_number,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,started_at,heartbeat_at,expires_at,finished_at,metadata) VALUES ($1,$2,$3,$4,'external_agent',$5,$1,$1,$6,$7,$8,$8,$8,$9,$10)",
				[
					attemptId,
					org,
					`item-${id}`,
					number,
					agent,
					state,
					outcome,
					AT,
					finishedAt,
					metadata,
				],
			);
		await attempt(
			`attempt-${id}`,
			1,
			expired ? "expired" : "running",
			expired ? "expired" : null,
			expired ? AT : null,
			row.lane === false ? {} : { lane: true },
		);
		if (row.superseded)
			await attempt(`attempt-${id}-next`, 2, "finished", "succeeded", AT, {
				lane: true,
			});
		await engine.query(
			"INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES ($1,$2,$3,$4,$5,'system','tedix',$6,$7)",
			[
				`event-${id}`,
				org,
				`item-${id}`,
				`attempt-${id}`,
				expired ? "attempt.expired" : "lane.stale",
				expired ? { outcome: "expired" } : { heartbeatAt: AT },
				AT,
			],
		);
		if (row.noticed)
			await engine.query(
				"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ($1,$2,$3,'coordination','Lane failed','Example','system','tedix','external_agent',$4,$5)",
				[`event-${id}`, org, `item-${id}`, agent, AT],
			);
	};

	return {
		db,
		engine,
		lane,
		noticed: async () =>
			(
				await engine.query<{ id: string }>(
					"SELECT id FROM work_interactions ORDER BY id",
				)
			).rows.map((row) => row.id),
		checkpoint: async () =>
			(
				await engine.query<{ through: string }>(
					"SELECT through FROM platform_cron_checkpoints WHERE schedule_id = 'stopped-lane-notices'",
				)
			).rows[0]?.through ?? null,
	};
}

it("notices eligible stops across organizations and skips an idle tick", async () => {
	const { db, engine, lane, noticed } = await fixture();
	await lane("noticed-old", { noticed: true });
	await lane("expired");
	await lane("stale-other-org", { org: OTHER_ORG, kind: "stale" });
	await lane("not-a-lane", { lane: false });
	await lane("superseded", { superseded: true });
	await lane("closed", { disposition: "completed" });
	expect(await notifyStoppedLanes(db, LATER)).toBe(2);
	expect(await noticed()).toEqual([
		"event-expired",
		"event-noticed-old",
		"event-stale-other-org",
	]);
	expect(
		(
			await engine.query(
				"SELECT org_id FROM work_interactions WHERE id = 'event-stale-other-org'",
			)
		).rows,
	).toEqual([{ org_id: OTHER_ORG }]);
	expect(await notifyStoppedLanes(db, LATER)).toBe(0);
});

it("drains more than one page of new stops in order", async () => {
	const { db, lane, noticed } = await fixture();
	await lane("old");
	await notifyStoppedLanes(db, LATER);
	const burst = Array.from(
		{ length: 150 },
		(_, i) => `burst-${String(i).padStart(3, "0")}`,
	);
	for (const id of burst) await lane(id);
	const first = burst.slice(0, 100).map((id) => `event-${id}`);

	await notifyStoppedLanes(db, LATER);
	expect(await noticed()).toEqual([...first, "event-old"]);
	await notifyStoppedLanes(db, LATER);
	expect(await noticed()).toEqual([
		...burst.map((id) => `event-${id}`),
		"event-old",
	]);
});

it("retries a stop when a tick dies before writing its notice", async () => {
	const { db, lane, noticed } = await fixture();
	await lane("retry");
	const failure = new Error("tick died before its notice was written");
	vi.spyOn(db, "insert").mockImplementationOnce(() => {
		throw failure;
	});
	await expect(notifyStoppedLanes(db, LATER)).rejects.toBe(failure);
	await notifyStoppedLanes(db, LATER);
	expect(await noticed()).toEqual(["event-retry"]);
});

it("replays old stops made eligible by reactivation or reopening", async () => {
	const { db, engine, lane, noticed, checkpoint } = await fixture();
	await lane("closed", { disposition: "cancelled" });
	await lane("away", { agent: "agent-away", kind: "stale" });
	await notifyStoppedLanes(db, LATER);
	await engine.exec(
		`UPDATE external_agent_principals SET status = 'active' WHERE id = 'agent-away';
		 UPDATE work_items SET disposition = 'accepted' WHERE id = 'item-closed';`,
	);
	await lane("new");
	await notifyStoppedLanes(db, LATER);
	expect(await noticed()).toEqual(["event-new"]);
	const advanced = await checkpoint();
	await notifyStoppedLanes(db, LATER, { wholeLedger: true });
	expect(await noticed()).toEqual(["event-away", "event-closed", "event-new"]);
	expect(await checkpoint()).toBe(advanced);
});
