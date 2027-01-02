import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { sendWorkAttemptMessage } from "./attempt-messages";
import { pauseWorkItemAttempt, resumeWorkItemAttempt } from "./attempt-pause";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { addWorkItemComment } from "./comments";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { createWorkInteraction } from "./interaction-creation";
import { respondToWorkInteraction } from "./interaction-responses";

const NOW = "2026-10-01T00:00:00.000Z";
const PAUSED_AT = "2026-10-01T00:10:00.000Z";
const RESUMED_AT = "2026-10-01T05:00:00.000Z";
const WORK = "22222222-2222-4222-8222-222222222222";
const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const ADMISSION = "33333333-3333-4333-8333-333333333333";
const HOLDER = { type: "tedi" as const, id: "worker" };
const target = { orgId: "org", workItemId: WORK, attemptId: ATTEMPT };

/** One running Attempt admitted for the fixture Work under the real guards. */
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('foreign','Foreign','foreign');
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active');
		INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('${WORK}','org','Fixture','accepted','${NOW}','spec');
		INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('${ADMISSION}','org','${WORK}',1,'spec','tedi','worker','admitted','${NOW}','2026-10-01T01:00:00.000Z','${NOW}');
	`);
	const insert = `
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,
			 attempt_number,started_at,heartbeat_at,expires_at,metadata)
		VALUES ($1,$2,'${WORK}','org','tedi','worker','running',1,'${NOW}','${NOW}','2026-10-01T01:00:00.000Z','{"caller":"kept"}');
	`;
	await engine.query(insert, [ATTEMPT, ADMISSION]);
	return { db, engine, insert };
}

const pause = (db: DbQueryClient, holder = HOLDER, orgId = target.orgId) =>
	pauseWorkItemAttempt(db, {
		...target,
		orgId,
		requester: holder,
		holder,
		reason: "Urgent Work needs the machine slot",
		pausedAt: PAUSED_AT,
	});

const resume = (
	db: DbQueryClient,
	executor: { type: "tedi"; id: string } = HOLDER,
) =>
	resumeWorkItemAttempt(db, {
		...target,
		executor,
		leaseTtlMs: 5 * 60_000,
		resumedAt: RESUMED_AT,
	});

describe("pausing and resuming an Attempt", () => {
	it("rejects a running Attempt without an admission at the database fence", async () => {
		const { engine, insert } = await fixture();
		await expect(
			engine.query(insert, ["44444444-4444-4444-8444-444444444444", null]),
		).rejects.toThrow(/admission/i);
	});

	it("lets only the holder pause and resume the same Attempt, with one event per transition", async () => {
		const { engine, db } = await fixture();
		const intruder = { type: "tedi" as const, id: "intruder" };
		await expect(pause(db, HOLDER, "foreign")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(pause(db, intruder)).rejects.toMatchObject({
			code: "STALE_ATTEMPT",
		});
		const paused = await pause(db);
		await expect(pause(db)).rejects.toMatchObject({ code: "NOT_READY" });
		expect(paused.attempt).toMatchObject({
			id: ATTEMPT,
			runtimeState: "waiting",
			outcome: null,
			finishedAt: null,
			expiresAt: "2026-10-02T00:10:00.000Z",
		});
		expect(paused.attempt.metadata.caller).toBe("kept");
		await expect(
			heartbeatWorkItemAttempt(db, {
				...target,
				executor: HOLDER,
				heartbeatAt: "2026-10-01T00:20:00.000Z",
				leaseTtlMs: 5 * 60_000,
			}),
		).rejects.toThrow(/ATTEMPT_PAUSED/);
		// No settled or extra Attempt: nothing counts toward the failure limit.
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_attempts WHERE work_item_id=$1 AND outcome IS NOT NULL",
					[WORK],
				)
			).rows,
		).toEqual([{ n: 0 }]);

		await expect(resume(db, intruder)).rejects.toMatchObject({
			code: "STALE_ATTEMPT",
		});
		const resumed = await resume(db);
		expect(resumed.attempt).toMatchObject({
			id: ATTEMPT,
			runtimeState: "running",
			heartbeatAt: RESUMED_AT,
			expiresAt: "2026-10-01T05:05:00.000Z",
		});
		expect(resumed.pause.resumedAt).toBe(RESUMED_AT);
		expect(
			(
				await engine.query(
					"SELECT event_type FROM work_events WHERE attempt_id=$1 ORDER BY occurred_at",
					[ATTEMPT],
				)
			).rows,
		).toEqual([
			{ event_type: "attempt.paused" },
			{ event_type: "attempt.resumed" },
		]);
		await expect(
			heartbeatWorkItemAttempt(db, {
				...target,
				executor: HOLDER,
				heartbeatAt: "2026-10-01T05:01:00.000Z",
				leaseTtlMs: 5 * 60_000,
			}),
		).resolves.toMatchObject({ runtimeState: "running" });
	});

	it("refuses to resume after the Work version changed", async () => {
		const { engine, db } = await fixture();
		await pause(db);
		await engine.exec(
			`UPDATE work_items SET version = version + 1 WHERE id='${WORK}'`,
		);
		await expect(resume(db)).rejects.toThrow(/WORK_VERSION_CHANGED/);
		expect(
			(
				await engine.query(
					"SELECT runtime_state FROM work_attempts WHERE id=$1",
					[ATTEMPT],
				)
			).rows,
		).toEqual([{ runtime_state: "waiting" }]);
	});
});

/** The owner's updates on a run, as the Work page composer sends them. */
async function ownerUpdates(
	db: DbQueryClient,
	engine: Awaited<ReturnType<typeof fixture>>["engine"],
) {
	await engine.exec(`
		INSERT INTO users (id,email) VALUES ('owner','owner@example.test');
		INSERT INTO organization_members (id,organization_id,user_id,email,role,status)
		VALUES ('member','org','owner','owner@example.test','owner','active');
		UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner' WHERE id='${WORK}';
	`);
	return (body: string) =>
		addWorkItemComment(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			workItemId: WORK,
			authorId: "owner",
			authorType: "user",
			body,
			createdAt: PAUSED_AT,
			opensOwnerUpdate: true,
		});
}

const stop = (db: DbQueryClient, type: "user" | "tedi" = "user") =>
	sendWorkAttemptMessage(db, {
		...target,
		kind: "stop",
		body: "",
		sender: { type, id: type === "user" ? "owner" : "worker" },
		at: PAUSED_AT,
	});

const settle = (
	db: DbQueryClient,
	outcome: "cancelled" | "succeeded",
	settledAt = RESUMED_AT,
) =>
	settleWorkItemAttempt(db, {
		...target,
		executor: HOLDER,
		outcome,
		settledAt,
	});

describe("settling a run with an unread owner update", () => {
	it("ends a paused run a person stopped, leaving every update unread", async () => {
		const { engine, db } = await fixture();
		const update = await ownerUpdates(db, engine);
		await update("Before the pause");
		await pause(db);
		await stop(db);
		await update("After the Stop");
		// Only a cancellation: the run cannot claim a result it never updated.
		await expect(settle(db, "succeeded")).rejects.toMatchObject({
			code: "NOT_READY",
		});
		await expect(settle(db, "cancelled")).resolves.toMatchObject({
			attempt: { outcome: "cancelled" },
			workItem: { disposition: "accepted", dispatchState: "held" },
		});
		expect(
			(
				await engine.query(
					"SELECT (SELECT count(*)::int FROM work_interactions WHERE status='open') AS open, (SELECT count(*)::int FROM work_interaction_responses) AS answers",
				)
			).rows,
		).toEqual([{ open: 2, answers: 0 }]);
	});

	it.each([
		["a paused run nobody stopped", true, null],
		["a paused run another agent stopped", true, "tedi"],
		["a running run a person stopped", false, "user"],
	] as const)("still waits for %s", async (_, paused, sender) => {
		const { engine, db } = await fixture();
		const update = await ownerUpdates(db, engine);
		await update("Please read");
		if (paused) await pause(db);
		if (sender) expect(await stop(db, sender)).not.toBeNull();
		// Inside the first lease, which a running run still holds.
		await expect(
			settle(db, "cancelled", "2026-10-01T00:30:00.000Z"),
		).rejects.toThrow(/owner-update/);
	});
});

describe("acknowledging an owner update", () => {
	const SECOND = "55555555-5555-4555-8555-555555555555";
	const LIVE = "2026-10-01T00:30:00.000Z";
	const acknowledge = (db: DbQueryClient, interactionId: string, now = LIVE) =>
		respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			interactionId,
			expectedVersion: 1,
			responder: HOLDER,
			responseKind: "coordination_update",
			body: "Read it.",
			resolvesRequest: false,
			now,
		});
	const ENDED = {
		code: "CONFLICT",
		message: expect.stringContaining("stays unacknowledged"),
	};

	async function updated() {
		const { engine, db } = await fixture();
		const update = await ownerUpdates(db, engine);
		const { id } = await update("Please read");
		const answers = async () =>
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_interaction_responses",
				)
			).rows;
		return { engine, db, update, id, answers };
	}

	it("refuses the stopped run after settlement, but not an unrelated question", async () => {
		const { db, id, answers } = await updated();
		await createWorkInteraction(db, {
			id: "question",
			orgId: "org",
			workItemId: WORK,
			kind: "question",
			subject: "Which file?",
			prompt: "Which file did you change?",
			creator: { type: "user", id: "owner" },
			targetType: "tedi",
			targetId: "worker",
			now: PAUSED_AT,
		});
		await pause(db);
		await stop(db);
		await settle(db, "cancelled");
		await expect(acknowledge(db, id, RESUMED_AT)).rejects.toMatchObject(ENDED);
		expect(await answers()).toEqual([{ n: 0 }]);
		await expect(
			respondToWorkInteraction(db, {
				id: "reply",
				orgId: "org",
				interactionId: "question",
				expectedVersion: 1,
				responder: HOLDER,
				responseKind: "answer",
				body: "None.",
				resolvesRequest: true,
				now: RESUMED_AT,
			}),
		).resolves.toMatchObject({ responseKind: "answer" });
	});

	it("refuses a replaced run's update to the same tedi, not the new run's", async () => {
		const { engine, db, update, id, answers } = await updated();
		await pause(db);
		await stop(db);
		await settle(db, "cancelled");
		await engine.exec(`
			INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			SELECT '${SECOND}',org_id,id,version,admission_spec_revision,'tedi','worker','admitted','${RESUMED_AT}','2026-10-01T06:00:00.000Z','${RESUMED_AT}' FROM work_items WHERE id='${WORK}';
			INSERT INTO work_attempts (id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ('${SECOND}','${SECOND}','${WORK}','org','tedi','worker','running',2,'${RESUMED_AT}','${RESUMED_AT}','2026-10-01T06:00:00.000Z');
		`);
		const next = await update("For the new run");
		await expect(acknowledge(db, id, RESUMED_AT)).rejects.toMatchObject(ENDED);
		await expect(acknowledge(db, next.id, RESUMED_AT)).resolves.toMatchObject({
			interactionId: next.id,
		});
		expect(await answers()).toEqual([{ n: 1 }]);
	});

	it.each([
		["a paused run", true, LIVE, true],
		[
			"a paused run after its hold lapsed",
			true,
			"2026-10-03T00:00:00.000Z",
			false,
		],
		["a running run", false, LIVE, true],
		["a running run after its lease lapsed", false, RESUMED_AT, false],
	] as const)("checks the lease of %s", async (_, paused, now, allowed) => {
		const { db, id, answers } = await updated();
		if (paused) await pause(db);
		const response = acknowledge(db, id, now);
		if (allowed)
			await expect(response).resolves.toMatchObject({ body: "Read it." });
		else await expect(response).rejects.toMatchObject(ENDED);
		expect(await answers()).toEqual([{ n: allowed ? 1 : 0 }]);
	});
});
