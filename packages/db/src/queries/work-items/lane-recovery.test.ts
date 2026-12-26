import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listWorkInteractionInbox } from "./interaction-inbox";
import { grantLaneAttempt } from "./lane-attempt-grants";
import { recoverStuckLaneWork } from "./lane-recovery";
import { CHECK_VERDICT_HOLD_REASON } from "./lane-verdict-hold-grants";
import { readWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { workItems } from "../../schema-pg/core";

const now = "2026-12-09T12:00:00.000Z";
const old = "2026-12-01T12:00:00.000Z";

async function fixture({ risk = "low", hygiene = false } = {}) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Seeds write Attempt history directly; admission is not under test.
	await engine.exec(`ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO organizations(id,name,slug) VALUES('org-acme','Example','example');
		INSERT INTO users(id,email) VALUES('owner','owner@example.test');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-owner','org-acme','owner','owner','owner@example.test','owner','active');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('project','org-acme','P','Project','${old}');`);
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,created_at,updated_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state,admission_spec_revision,risk_level,accountable_owner_type,accountable_owner_id) VALUES('work','org-acme','Fix widget',$1,$1,'accepted',3,'project',$2,'{}','external_agent','codex','ready','test',$3,'user','owner')",
		[old, { version: 1, doneLooksLike: "ok" }, risk],
	);
	if (hygiene)
		await engine.exec(
			`UPDATE work_items SET work_class='hygiene', purpose_exception_expires_at='2026-12-10T00:00:00.000Z'`,
		);
	const attempt = (
		n: number,
		{
			outcome = "failed",
			finishedAt = old,
			summary,
			metadata,
		}: {
			outcome?: string;
			finishedAt?: string;
			summary?: string;
			metadata?: Record<string, unknown>;
		} = {},
	) =>
		engine.query(
			`INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,external_session_key,started_at,heartbeat_at,finished_at,summary,metadata)
			VALUES($1, 'org-acme', 'work', $2, $3, $4, 'external_agent', 'agent', 'session', 'codex:session', $5, $5, $6, $7, $8)`,
			[
				`attempt-${n}`,
				n,
				outcome === "succeeded" ? "finished" : "failed",
				outcome,
				old,
				finishedAt,
				summary ?? null,
				{ dispatchVersion: 3, failureSource: "agent", ...metadata },
			],
		);
	const recover = () => recoverStuckLaneWork(db, now);
	const ownerInbox = () =>
		listWorkInteractionInbox(db, {
			orgId: "org-acme",
			targetType: "user",
			targetId: "owner",
			states: ["open"],
			observedAt: now,
		});
	return { engine, db, attempt, recover, ownerInbox };
}

it("asks the owner once after the automatic retry and clears the hold with one owner grant", async () => {
	const { engine, db, attempt, recover, ownerInbox } = await fixture({
		hygiene: true,
	});
	await attempt(1);
	await attempt(2);
	expect(await recover()).toMatchObject({
		laneRerouted: 1,
		laneFailureQuestions: 0,
	});
	expect(await recover()).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 0,
	});
	await attempt(3, { finishedAt: now, summary: "The build failed." });
	await engine.exec(`INSERT INTO work_interactions
		(id, org_id, work_item_id, project_id, kind, subject, prompt, creator_type, creator_id, target_type, target_id, created_at, metadata)
		VALUES ('lane-failure-limit:work:3', 'org-acme', 'work', 'project', 'question', 'Old question', 'Should it run again?', 'system', 'tedix', 'user', 'owner', '${old}', '{"source":"lane-failure-limit"}')`);
	expect((await recover()).laneFailureQuestions).toBe(1);
	await recover();
	expect((await ownerInbox()).data).toMatchObject([
		{
			request: {
				metadata: {
					decisionCard: { kind: "decision" },
					laneRetry: {
						attemptId: "attempt-3",
						summary: "The build failed.",
						workItemVersion: 3,
					},
				},
			},
		},
	]);
	const retry = {
		orgId: "org-acme",
		workItemId: "work",
		attemptId: "attempt-3",
		expectedWorkItemVersion: 3,
		requireFailureLimit: true,
		requireAccountableOwner: true,
		actor: { type: "user", id: "owner" } as const,
		reason: "Allow one more run",
		now,
	};
	await expect(
		grantLaneAttempt(db, { ...retry, expectedWorkItemVersion: 2 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		grantLaneAttempt(db, {
			...retry,
			actor: { type: "user", id: "someone-else" },
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		grantLaneAttempt(db, { ...retry, actor: { type: "tedi", id: "owner" } }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await grantLaneAttempt(db, retry);
	const readiness = await readWorkItemReadiness(db, {
		orgId: "org-acme",
		workItemId: "work",
		derivedAt: now,
	});
	expect(readiness?.readiness.ready).toBe(true);
	expect(
		(await engine.query("SELECT status FROM work_interactions ORDER BY id"))
			.rows,
	).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
});

it("recovers an already recorded Check grant only for the latest run of the held version", async () => {
	const { engine, db, attempt, recover } = await fixture();
	await db.update(workItems).set({
		deadline: now,
		dispatchState: "held",
		metadata: {
			reviewStep: "check",
			laneDispatch: { reason: CHECK_VERDICT_HOLD_REASON },
		},
	});
	await attempt(1);
	await attempt(2);
	const recordGrant = (
		id: string,
		attemptId: string,
		workItemVersion: number,
	) =>
		engine.query(
			`INSERT INTO work_events(id, org_id, work_item_id, attempt_id, event_type, actor_type, actor_id, payload, occurred_at)
			VALUES ($1, 'org-acme', 'work', $2, 'lane.attempt_granted', 'external_agent', 'lead', $3, $4)`,
			[id, attemptId, { workItemVersion }, old],
		);
	await recordGrant("grant-1", "attempt-1", 3);
	expect((await recover()).laneCheckHoldsReleased).toBe(0);
	await recordGrant("grant-2", "attempt-2", 2);
	expect((await recover()).laneCheckHoldsReleased).toBe(0);
	await engine.exec(
		`UPDATE work_events SET payload = '{"workItemVersion":3}' WHERE id = 'grant-2'`,
	);
	expect((await recover()).laneCheckHoldsReleased).toBe(1);
	expect((await recover()).laneCheckHoldsReleased).toBe(0);
	expect(
		await db.select({ metadata: workItems.metadata }).from(workItems),
	).toEqual([{ metadata: { reviewStep: "check", laneDispatch: {} } }]);
});

it.each([
	{ outcome: "failed", cap: 2, state: "ready" },
	{ outcome: "rejected", cap: 1, state: "evaluation_required" },
	{ outcome: "succeeded", cap: 2, state: "evaluation_required" },
	// Its commit went to a review; a person's own cancellation stays final.
	{
		outcome: "cancelled",
		cap: 2,
		state: "ready",
		metadata: { tediCommit: { state: "needs_review" } },
	},
	{ outcome: "cancelled", cap: 2, state: "evaluation_required" },
])(
	"recovers the legacy $outcome hold only without a final result: $state",
	async ({ outcome, cap, state, metadata }) => {
		const { db, attempt, recover } = await fixture({ hygiene: true });
		await attempt(1, { outcome, metadata });
		const reason =
			"An earlier run already recorded a result for this version of the task, so no agent starts it again.";
		await db.update(workItems).set({
			version: 4,
			maxAttempts: cap,
			dispatchState: "held",
			metadata: {
				laneDispatch: {
					reason,
					note: `Admission held: Attempt attempt-1 already recorded a ${outcome} result for Work revision 3. A new Work revision is dispatched again.`,
					repository: "example/ops",
				},
			},
		});
		expect((await recover()).lanePlanHoldsReleased).toBe(
			state === "ready" || outcome === "rejected" ? 1 : 0,
		);
		const { data } = await listWorkItemReadinessProjection(db, {
			orgId: "org-acme",
			workItemIds: ["work"],
			observedAt: now,
		});
		expect(data[0]).toMatchObject({
			workItem: { version: 4 },
			readiness: { state },
		});
		if (outcome === "rejected")
			expect(data[0]?.readiness.reasons[0]?.detail).toContain(
				"task failure limit",
			);
	},
);

it("asks on high-risk Work without automatically retrying and retires the decision after revision", async () => {
	const { engine, db, attempt, recover, ownerInbox } = await fixture({
		risk: "high",
	});
	await attempt(1);
	await attempt(2);
	await engine.exec("UPDATE organization_members SET status='deactivated'");
	expect((await recover()).laneFailureQuestions).toBe(0);
	await engine.exec("UPDATE organization_members SET status='active'");
	expect(await recover()).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 1,
	});
	await db.update(workItems).set({ version: 4 });
	expect((await ownerInbox()).data).toEqual([]);
	await recover();
	expect(
		(await engine.query("SELECT status FROM work_interactions")).rows,
	).toEqual([{ status: "cancelled" }]);
});

it("releases a reasonless plan hold after 24 hours but keeps one with a reason", async () => {
	const { engine, recover } = await fixture();
	await engine.exec(
		`UPDATE work_items SET dispatch_state='held', metadata='{"laneDispatch":{"reason":"Wait for LEAD"}}'`,
	);
	expect((await recover()).lanePlanHoldsReleased).toBe(0);
	await engine.exec(`UPDATE work_items SET metadata='{}', updated_at='${now}'`);
	expect((await recover()).lanePlanHoldsReleased).toBe(0);
	await engine.exec(`UPDATE work_items SET updated_at='${old}'`);
	expect((await recover()).lanePlanHoldsReleased).toBe(1);
});

const coordinator = "claude-code:lead-session";

async function coordinatorFixture(lastEventAt: string) {
	const setup = await fixture({ risk: "medium" });
	const { engine, db } = setup;
	await db.update(workItems).set({
		dispatchState: "held",
		metadata: {
			agentHarness: "claude-code",
			agentSession: coordinator,
			laneDispatch: { note: "Wait for LEAD", repository: "example/ops" },
		},
	});
	// An open request blocks the inactivity sweep, but not orphan recovery.
	await engine.exec(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,created_at)
		VALUES('open','org-acme','work','handoff','open','Review a Work blocker','Waiting','system','tedix','${old}')`);
	await engine.query(
		`INSERT INTO work_agent_sessions(id,organization_id,user_id,harness,session_key,state,state_since,last_event_at)
		VALUES('board','org-acme','owner','claude-code','lead-session','working',$1,$2)`,
		[old, lastEventAt],
	);
	return setup;
}

it("releases an ended coordinator's hold and records the release once", async () => {
	const { engine, recover } = await coordinatorFixture(
		"2026-12-09T06:00:00.000Z",
	);
	expect((await recover()).lanePlanHoldsReleased).toBe(0);

	await engine.exec("UPDATE work_agent_sessions SET state='ended'");
	expect((await recover()).lanePlanHoldsReleased).toBe(1);
	await recover();
	expect((await engine.query("SELECT metadata FROM work_items")).rows).toEqual([
		{
			metadata: {
				agentHarness: "claude-code",
				agentSession: coordinator,
				laneDispatch: { repository: "example/ops" },
			},
		},
	]);
	expect(
		(await engine.query("SELECT event_type, payload FROM work_events")).rows,
	).toEqual([
		{
			event_type: "lane.plan_hold_released",
			payload: expect.objectContaining({ coordinatorSession: coordinator }),
		},
	]);
	expect(
		(await engine.query("SELECT body FROM work_item_comments")).rows,
	).toEqual([{ body: expect.stringContaining(coordinator) }]);
});

it("keeps a stale coordinator's hold until the running Attempt is gone", async () => {
	const { engine, recover } = await coordinatorFixture(old);
	await engine.exec(
		`INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,executor_type,executor_id,executor_session_id,external_session_key,started_at,heartbeat_at)
		VALUES('running','org-acme','work',1,'running','external_agent','agent','session','codex:session','${old}','${old}')`,
	);
	expect((await recover()).lanePlanHoldsReleased).toBe(0);
	await engine.exec("DELETE FROM work_attempts");
	expect((await recover()).lanePlanHoldsReleased).toBe(1);
});
