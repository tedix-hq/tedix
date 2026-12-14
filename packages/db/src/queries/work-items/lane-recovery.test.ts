import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { workItems } from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	CHECK_VERDICT_HOLD_REASON,
	grantLaneAttempt,
} from "./lane-attempt-grants";
import { listWorkInteractionInbox } from "./interaction-inbox";
import { recoverStuckLaneWork } from "./lane-recovery";
import { readWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";

const now = "2026-12-09T12:00:00.000Z";
const old = "2026-12-01T12:00:00.000Z";

function fixture(risk = "low") {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO organizations(id,name,slug) VALUES('org-acme','Example','example');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-owner','org-acme','owner','owner','owner@example.test','owner','active');`);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,updated_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state,admission_spec_revision,risk_level,accountable_owner_type,accountable_owner_id) VALUES('work','org-acme','Fix widget',?,?,'accepted',3,'project',?,'{}','external_agent','codex','ready','test',?,'user','owner')",
		)
		.run(old, old, JSON.stringify({ version: 1, doneLooksLike: "ok" }), risk);
	const attempt = (
		n: number,
		finishedAt = old,
		summary: string | null = null,
	) =>
		sqlite
			.prepare(
				"INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,started_at,heartbeat_at,finished_at,summary,metadata) VALUES(?,?,?,?,'failed','failed','external_agent','agent','session',?,?,?,?,?)",
			)
			.run(
				`attempt-${n}`,
				"org-acme",
				"work",
				n,
				old,
				old,
				finishedAt,
				summary,
				JSON.stringify({ dispatchVersion: 3, failureSource: "agent" }),
			);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)), attempt };
}

it("asks the owner once after the automatic retry and clears the hold with one owner grant", async () => {
	const { sqlite, db, attempt } = fixture();
	sqlite.exec(
		`UPDATE work_items SET work_class='hygiene', purpose_exception_expires_at='2026-12-10T00:00:00.000Z'`,
	);
	attempt(1);
	attempt(2);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 1,
		laneFailureQuestions: 0,
	});
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 0,
	});
	attempt(3, now, "The build failed.");
	sqlite.exec(`INSERT INTO work_interactions
		(id, org_id, work_item_id, project_id, kind, subject, prompt, creator_type, creator_id, target_type, target_id, created_at, metadata)
		VALUES ('lane-failure-limit:work:3', 'org-acme', 'work', 'project', 'question', 'Old question', 'Should it run again?', 'system', 'tedix', 'user', 'owner', '${old}', '{"source":"lane-failure-limit"}')`);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 1,
	});
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneFailureQuestions: 0,
	});
	const inbox = (targetId: string) =>
		listWorkInteractionInbox(db, {
			orgId: "org-acme",
			targetType: "user",
			targetId,
			states: ["open"],
			observedAt: now,
		});
	expect((await inbox("owner")).data).toMatchObject([
		{
			request: {
				targetId: "owner",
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
	expect((await inbox("someone-else")).data).toEqual([]);
	const read = async () =>
		(
			await readWorkItemReadiness(db, {
				orgId: "org-acme",
				workItemId: "work",
				derivedAt: now,
			})
		)?.readiness;
	expect(await read()).toMatchObject({
		ready: false,
		laneRetry: {
			workItemVersion: 3,
			attemptId: "attempt-3",
			summary: "The build failed.",
		},
	});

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
	await expect(grantLaneAttempt(db, retry)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(await read()).toMatchObject({ ready: true });
	expect(
		sqlite.prepare("SELECT status FROM work_interactions ORDER BY id").all(),
	).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
});

it("recovers an already recorded Check grant only for the latest run of the held version", async () => {
	const { sqlite, db, attempt } = fixture();
	await db.update(workItems).set({
		deadline: now,
		dispatchState: "held",
		metadata: {
			reviewStep: "check",
			laneDispatch: { reason: CHECK_VERDICT_HOLD_REASON },
		},
	});
	attempt(1);
	attempt(2);
	const recordGrant = sqlite.prepare(
		`INSERT INTO work_events(id, org_id, work_item_id, attempt_id, event_type, actor_type, actor_id, payload, occurred_at)
		 VALUES (?, 'org-acme', 'work', ?, 'lane.attempt_granted', 'external_agent', 'lead', ?, ?)`,
	);
	recordGrant.run("grant-1", "attempt-1", '{"workItemVersion":3}', old);
	expect((await recoverStuckLaneWork(db, now)).laneCheckHoldsReleased).toBe(0);
	recordGrant.run("grant-2", "attempt-2", '{"workItemVersion":2}', old);
	expect((await recoverStuckLaneWork(db, now)).laneCheckHoldsReleased).toBe(0);
	sqlite.exec(
		`UPDATE work_events SET payload = '{"workItemVersion":3}' WHERE id = 'grant-2'`,
	);
	expect((await recoverStuckLaneWork(db, now)).laneCheckHoldsReleased).toBe(1);
	expect((await recoverStuckLaneWork(db, now)).laneCheckHoldsReleased).toBe(0);
	expect(
		await db.select({ metadata: workItems.metadata }).from(workItems),
	).toEqual([
		{ metadata: { reviewStep: "check", laneDispatch: { reason: null } } },
	]);
});

it.each([
	{ outcome: "failed", cap: 2, state: "ready" },
	{ outcome: "rejected", cap: 1, state: "evaluation_required" },
	{ outcome: "succeeded", cap: 2, state: "evaluation_required" },
])(
	"recovers the legacy $outcome hold only for failed or rejected results",
	async ({ outcome, cap, state }) => {
		const { sqlite, db, attempt } = fixture();
		sqlite.exec(
			`UPDATE work_items SET work_class='hygiene', purpose_exception_expires_at='2026-12-10T00:00:00.000Z'`,
		);
		attempt(1);
		sqlite.exec(`DROP TRIGGER work_attempt_admission_update_guard;
		UPDATE work_attempts SET outcome = '${outcome}'`);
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
		const read = async () =>
			(
				await listWorkItemReadinessProjection(db, {
					orgId: "org-acme",
					workItemIds: ["work"],
					observedAt: now,
				})
			).data[0]!;
		expect((await read()).readiness.reasons[0]?.detail).toBe(reason);
		expect((await recoverStuckLaneWork(db, now)).lanePlanHoldsReleased).toBe(
			outcome === "succeeded" ? 0 : 1,
		);
		const { workItem, readiness } = await read();
		expect(workItem.version).toBe(4);
		expect(readiness.state).toBe(state);
		if (outcome === "rejected")
			expect(readiness.reasons[0]?.detail).toContain("task failure limit");
		if (outcome === "succeeded")
			expect(readiness.reasons[0]?.detail).toBe(reason);
		else {
			const [stored] = await db
				.select({ metadata: workItems.metadata })
				.from(workItems);
			expect(stored?.metadata?.laneDispatch).toEqual({
				repository: "example/ops",
			});
		}
	},
);

it("asks on high-risk Work without automatically retrying and retires the decision after revision", async () => {
	const { sqlite, db, attempt } = fixture("high");
	attempt(1);
	attempt(2);
	sqlite.exec("UPDATE organization_members SET status='deactivated'");
	expect((await recoverStuckLaneWork(db, now)).laneFailureQuestions).toBe(0);
	sqlite.exec("UPDATE organization_members SET status='active'");
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 1,
	});
	await db.update(workItems).set({ version: 4 });
	const inbox = await listWorkInteractionInbox(db, {
		orgId: "org-acme",
		targetType: "user",
		targetId: "owner",
		states: ["open"],
		observedAt: now,
	});
	expect(inbox.data).toEqual([]);
	expect((await recoverStuckLaneWork(db, now)).laneFailureQuestions).toBe(0);
	expect(sqlite.prepare("SELECT status FROM work_interactions").all()).toEqual([
		{ status: "cancelled" },
	]);
});

it("releases a reasonless plan hold after 24 hours but keeps one with a reason", async () => {
	const { sqlite, db } = fixture();
	sqlite.exec(
		`UPDATE work_items SET dispatch_state='held', metadata='{"laneDispatch":{"reason":"Wait for LEAD"}}'`,
	);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	sqlite.exec(`UPDATE work_items SET metadata='{"laneDispatch":{}}'`);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 1,
	});
	expect(sqlite.prepare("SELECT dispatch_state FROM work_items").get()).toEqual(
		{ dispatch_state: "ready" },
	);
});

it("releases a plan hold once its coordinator session is gone and leaves a live coordinator's hold", async () => {
	const { sqlite, db } = fixture("medium");
	const coordinator = "claude-code:lead-session";
	sqlite
		.prepare(
			`UPDATE work_items SET dispatch_state='held', metadata=? WHERE id='work'`,
		)
		.run(
			JSON.stringify({
				agentHarness: "claude-code",
				agentSession: coordinator,
				laneDispatch: {
					note: "LEAD: wait for Aaron",
					repository: "example/ops",
				},
			}),
		);
	const report = (state: string, lastEventAt: string) =>
		sqlite
			.prepare(
				`INSERT OR REPLACE INTO work_agent_sessions(id,organization_id,user_id,harness,session_key,state,state_since,last_event_at) VALUES('board','org-acme','owner','claude-code','lead-session',?,?,?)`,
			)
			.run(state, old, lastEventAt);
	const held = () =>
		sqlite.prepare("SELECT dispatch_state AS state FROM work_items").get();

	report("working", "2026-12-09T06:00:00.000Z");
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	expect(held()).toEqual({ state: "held" });

	// An old runner request that is still open does not keep the hold.
	sqlite
		.prepare(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,created_at) VALUES('open','org-acme','work','handoff','open','Review a Work blocker','Waiting','system','tedix',?)`,
		)
		.run(old);
	report("ended", "2026-12-09T06:00:00.000Z");
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 1,
	});
	expect(held()).toEqual({ state: "ready" });
	expect(sqlite.prepare("SELECT metadata FROM work_items").get()).toEqual({
		metadata: JSON.stringify({
			agentHarness: "claude-code",
			agentSession: coordinator,
			laneDispatch: { repository: "example/ops" },
		}),
	});
	expect(
		sqlite.prepare("SELECT event_type, payload FROM work_events").all(),
	).toEqual([
		{
			event_type: "lane.plan_hold_released",
			payload: expect.stringContaining(coordinator),
		},
	]);
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{ body: expect.stringContaining(coordinator) },
	]);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
});

it("releases a plan hold whose coordinator stopped reporting, but not one with a reason or a running Attempt", async () => {
	const { sqlite, db } = fixture();
	sqlite
		.prepare(
			`UPDATE work_items SET dispatch_state='held', metadata=? WHERE id='work'`,
		)
		.run(
			JSON.stringify({
				agentHarness: "claude-code",
				agentSession: "claude-code:lead-session",
				laneDispatch: { reason: "Native state is missing" },
			}),
		);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	sqlite.exec(
		`UPDATE work_items SET metadata='{"agentHarness":"claude-code","agentSession":"claude-code:lead-session"}'`,
	);
	sqlite.exec(
		`INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,executor_type,executor_id,executor_session_id,started_at,heartbeat_at) VALUES('running','org-acme','work',1,'running','external_agent','agent','session','${old}','${old}')`,
	);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	sqlite.exec("DELETE FROM work_attempts");
	// A hold with no recorded coordinator is left to the inactivity rule.
	sqlite.exec(`UPDATE work_items SET metadata='{}', updated_at='${now}'`);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	sqlite.exec(
		`UPDATE work_items SET metadata='{"agentHarness":"claude-code","agentSession":"claude-code:lead-session"}', updated_at='${old}'`,
	);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 1,
	});
});
