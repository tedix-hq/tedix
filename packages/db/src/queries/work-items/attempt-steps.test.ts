import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	workAttemptMessages,
	workAttemptSteps,
} from "../../schema/work-attempt-activity";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { appendWorkAttemptSteps } from "./attempt-step-writes";
import { isWorkAttemptCurrentAndLive } from "./attempt-liveness";
import { listWorkAttemptSteps } from "./attempt-step-reads";
import {
	queueWorkItemFollowUp,
	recordWorkAttemptMessageDelivery,
	sendWorkAttemptMessage,
} from "./attempt-messages";
import { addWorkItemComment } from "./comments";

const start = "2026-10-01T00:00:00.000Z";
const during = "2026-10-01T00:01:00.000Z";
const expiry = "2026-10-01T00:05:00.000Z";
const runner = {
	orgId: "org",
	workItemId: "work",
	attemptId: "attempt",
	executor: { type: "external_agent" as const, id: "agent" },
	sessionId: "session",
	externalSessionKey: "codex:session",
	at: during,
};
const owner = { type: "user" as const, id: "owner" };
const step = (seq: number, text = `step ${seq}`) => ({
	seq,
	at: 1_000 + seq,
	kind: "message" as const,
	text,
});
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Seed and end Attempts directly; admission and settlement are outside this suite.
	await engine.exec(`
		ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
		ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_update_guard;
		INSERT INTO organizations(id, name, slug) VALUES ('org', 'Example', 'example');
	`);
	await db.insert(coreTable(db, workItems)).values({
		id: "work",
		orgId: "org",
		title: "Run log fixture",
		disposition: "accepted",
		admissionSpecRevision: "test",
		createdAt: start,
	});
	await db.insert(coreTable(db, workAttempts)).values({
		id: "attempt",
		orgId: "org",
		workItemId: "work",
		executorType: "external_agent",
		executorId: "agent",
		executorSessionId: "session",
		externalSessionKey: "codex:session",
		runId: "native-run",
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: start,
		heartbeatAt: start,
		expiresAt: expiry,
	});
	return { db, engine };
}

describe("run steps and steering messages", () => {
	it("stores each seq once, so a retried report adds nothing", async () => {
		const { db } = await fixture();
		// More than one insert chunk, to cover the bound-parameter split.
		const steps = Array.from({ length: 30 }, (_, index) => step(index));
		await expect(
			appendWorkAttemptSteps(db, { ...runner, steps }),
		).resolves.toMatchObject({ accepted: 30, pending: [] });
		await expect(
			appendWorkAttemptSteps(db, {
				...runner,
				steps: [step(29, "changed"), step(30)],
			}),
		).resolves.toMatchObject({ accepted: 1 });
		const listed = await listWorkAttemptSteps(db, {
			orgId: "org",
			workItemId: "work",
			afterSeq: 28,
			at: during,
		});
		expect(listed.attempt?.runId).toBe("native-run");
		expect(listed.steps.map(({ seq, text }) => [seq, text])).toEqual([
			[29, "step 29"],
			[30, "step 30"],
		]);
	});

	it("hands a follow-up sent before the first Attempt to the runner that starts the run", async () => {
		const { db, engine } = await fixture();
		await engine.exec("DELETE FROM work_attempts");
		const waiting = await queueWorkItemFollowUp(db, {
			orgId: "org",
			workItemId: "work",
			body: "Also cover page zero",
			sender: owner,
			at: start,
		});
		expect(waiting).toMatchObject({ attemptId: "", deliveredAt: null });
		await expect(
			listWorkAttemptSteps(db, { orgId: "org", workItemId: "work" }),
		).resolves.toMatchObject({
			attemptId: null,
			messages: [{ id: waiting!.id }],
		});

		await db.insert(coreTable(db, workAttempts)).values({
			id: "attempt",
			orgId: "org",
			workItemId: "work",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:session",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: start,
			heartbeatAt: start,
			expiresAt: expiry,
		});
		// Once a run exists, a follow-up goes to it instead.
		await expect(
			queueWorkItemFollowUp(db, {
				orgId: "org",
				workItemId: "work",
				body: "late",
				sender: owner,
			}),
		).resolves.toBeNull();
		const report = await appendWorkAttemptSteps(db, { ...runner, steps: [] });
		expect(report.pending).toMatchObject([
			{ id: waiting!.id, attemptId: "attempt", deliveredAt: during },
		]);
	});

	it("replays only an exact message ID retry for the named Attempt", async () => {
		const { db, engine } = await fixture();
		const input = {
			orgId: runner.orgId,
			workItemId: runner.workItemId,
			attemptId: runner.attemptId,
			messageId: "native-feedback",
			kind: "follow_up" as const,
			body: "Review the selected line",
			sender: owner,
			at: start,
		};
		const original = await sendWorkAttemptMessage(db, input);
		expect(original).toMatchObject({ id: input.messageId, createdAt: start });
		await expect(
			sendWorkAttemptMessage(db, { ...input, at: during }),
		).resolves.toEqual(original);
		for (const change of [
			{ body: "Different text" },
			{ interrupt: true },
			{ kind: "stop" as const },
			{ sender: { ...owner, id: "another-owner" } },
			{ sender: { ...owner, type: "tedi" as const } },
			{ attemptId: undefined },
			{ orgId: "other-org" },
			{ workItemId: "other-work" },
		]) {
			await expect(
				sendWorkAttemptMessage(db, { ...input, ...change }),
			).resolves.toBeNull();
		}
		await engine.exec(
			`UPDATE work_attempts SET runtime_state='finished', outcome='succeeded', finished_at='${during}'`,
		);
		await db.insert(coreTable(db, workAttempts)).values({
			id: "successor",
			orgId: runner.orgId,
			workItemId: runner.workItemId,
			executorType: "tedi",
			executorId: "other-agent",
			attemptNumber: 2,
			runtimeState: "running",
			startedAt: during,
			heartbeatAt: during,
			expiresAt: expiry,
		});
		await expect(
			sendWorkAttemptMessage(db, {
				...input,
				attemptId: "successor",
				at: during,
			}),
		).resolves.toBeNull();
		await expect(
			sendWorkAttemptMessage(db, { ...input, at: during }),
		).resolves.toEqual(original);
		expect(await db.select().from(coreTable(db, workAttemptMessages))).toEqual([
			original,
		]);
	});

	it("records exact-Attempt receipts monotonically after settlement", async () => {
		const { db, engine } = await fixture();
		const scope = {
			orgId: runner.orgId,
			workItemId: runner.workItemId,
			attemptId: runner.attemptId,
		};
		const send = (messageId: string) =>
			sendWorkAttemptMessage(db, {
				...scope,
				messageId,
				kind: "follow_up",
				body: "Review the selected line",
				sender: owner,
				at: start,
			});
		const delivered = await send("delivered-first");
		const applied = await send("applied-first");
		await db.insert(coreTable(db, workAttemptMessages)).values({
			...delivered!,
			id: "other-attempt-message",
			attemptId: "another-attempt",
		});
		await recordWorkAttemptMessageDelivery(db, {
			...scope,
			deliveredIds: [delivered!.id],
			appliedIds: [],
			at: during,
		});
		await engine.exec(
			`UPDATE work_attempts SET runtime_state='finished', outcome='succeeded', finished_at='${during}'`,
		);
		const receipt = {
			...scope,
			deliveredIds: [],
			appliedIds: [applied!.id, delivered!.id, "other-attempt-message"],
			at: expiry,
		};
		await recordWorkAttemptMessageDelivery(db, receipt);
		await recordWorkAttemptMessageDelivery(db, {
			...receipt,
			at: "2026-10-01T00:06:00.000Z",
		});
		const rows = await db.select().from(coreTable(db, workAttemptMessages));
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: delivered!.id,
					deliveredAt: during,
					appliedAt: expiry,
				}),
				expect.objectContaining({
					id: applied!.id,
					deliveredAt: expiry,
					appliedAt: expiry,
				}),
				expect.objectContaining({
					id: "other-attempt-message",
					deliveredAt: null,
					appliedAt: null,
				}),
			]),
		);
	});

	it("returns a message until the runner reports it applied", async () => {
		const { db } = await fixture();
		const followUp = await sendWorkAttemptMessage(db, {
			orgId: "org",
			workItemId: "work",
			kind: "follow_up",
			body: "Also update the guide",
			sender: owner,
			at: "2026-10-01T00:00:30.000Z",
		});
		const stop = await sendWorkAttemptMessage(db, {
			orgId: "org",
			workItemId: "work",
			kind: "stop",
			body: "",
			sender: owner,
			at: "2026-10-01T00:00:40.000Z",
		});
		const first = await appendWorkAttemptSteps(db, { ...runner, steps: [] });
		expect(first.pending.map((message) => message.id)).toEqual([
			followUp!.id,
			stop!.id,
		]);
		expect(first.pending[0]).toMatchObject({
			deliveredAt: during,
			appliedAt: null,
			senderId: "owner",
		});
		// The first answer may have been lost: the next report gets both again,
		// and the time of the first hand-over is kept.
		const retry = await appendWorkAttemptSteps(db, {
			...runner,
			steps: [],
			at: "2026-10-01T00:01:30.000Z",
		});
		expect(retry.pending).toEqual(first.pending);
		// A message acknowledged in a report is not part of that report's answer.
		const second = await appendWorkAttemptSteps(db, {
			...runner,
			steps: [step(0)],
			appliedMessageIds: [followUp!.id],
			at: "2026-10-01T00:02:00.000Z",
		});
		expect(second.accepted).toBe(1);
		expect(second.pending.map((message) => message.id)).toEqual([stop!.id]);
		const third = await appendWorkAttemptSteps(db, {
			...runner,
			steps: [],
			appliedMessageIds: [stop!.id],
			at: "2026-10-01T00:02:30.000Z",
		});
		expect(third).toEqual({
			accepted: 0,
			acceptedSeqs: [],
			pending: [],
			inspections: [],
		});
		const { messages } = await listWorkAttemptSteps(db, {
			orgId: "org",
			workItemId: "work",
			at: during,
		});
		expect(
			messages.map(({ kind, deliveredAt, appliedAt }) => ({
				kind,
				deliveredAt,
				appliedAt,
			})),
		).toEqual([
			{
				kind: "follow_up",
				deliveredAt: during,
				appliedAt: "2026-10-01T00:02:00.000Z",
			},
			{
				kind: "stop",
				deliveredAt: during,
				appliedAt: "2026-10-01T00:02:30.000Z",
			},
		]);
	});

	it("resumes ordinary messages without carrying owner comment updates into a replacement Attempt", async () => {
		const { db, engine } = await fixture();
		const send = (body: string, at: string) =>
			sendWorkAttemptMessage(db, {
				orgId: "org",
				workItemId: "work",
				kind: "follow_up",
				body,
				sender: owner,
				at,
			});
		const applied = await send("Applied before the interruption", start);
		const waiting = await send(
			"Received, not applied",
			"2026-10-01T00:00:10.000Z",
		);
		const unseen = await send("Never received", "2026-10-01T00:00:50.000Z");
		await engine.exec(`
			INSERT INTO organization_members(id, organization_id, user_id, descope_user_id, email)
			VALUES ('owner-member', 'org', 'owner', 'owner', 'owner@example.test');
			INSERT INTO external_agent_principals(id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id)
			VALUES ('agent', 'org', 'builder', 'Builder', 'owner_user', 'owner', 'user', 'owner');
		`);
		await db.update(coreTable(db, workItems)).set({
			accountableOwnerType: owner.type,
			accountableOwnerId: owner.id,
		});
		const update = await addWorkItemComment(db, {
			id: "owner-update",
			orgId: runner.orgId,
			workItemId: runner.workItemId,
			authorType: owner.type,
			authorId: owner.id,
			body: "Review the revised brief before closeout",
			createdAt: "2026-10-01T00:00:15.000Z",
			opensOwnerUpdate: true,
		});
		const first = await appendWorkAttemptSteps(db, {
			...runner,
			steps: [],
			appliedMessageIds: [applied!.id],
			at: "2026-10-01T00:00:20.000Z",
		});
		expect(first.pending.find(({ id }) => id === update.id)).toMatchObject({
			attemptId: runner.attemptId,
			appliedAt: null,
		});
		const successor = (id: string, session: string, attemptNumber: number) =>
			db.insert(coreTable(db, workAttempts)).values({
				id,
				orgId: "org",
				workItemId: "work",
				executorType: "external_agent",
				executorId: "agent",
				executorSessionId: "session",
				externalSessionKey: session,
				runtimeState: "running",
				attemptNumber,
				startedAt: during,
				heartbeatAt: during,
				expiresAt: expiry,
			});
		const resumed = { ...runner, attemptId: "resumed" };
		const end = (id: string, outcome: string) =>
			engine.exec(
				`UPDATE work_attempts SET runtime_state='${outcome === "expired" ? "expired" : "finished"}', outcome='${outcome}', finished_at='${during}' WHERE id='${id}'`,
			);

		// A run that ended on its own verdict hands nothing on.
		await end("attempt", "cancelled");
		await successor("resumed", "codex:session", 2);
		await expect(
			appendWorkAttemptSteps(db, { ...resumed, steps: [] }),
		).resolves.toEqual({
			accepted: 0,
			acceptedSeqs: [],
			pending: [],
			inspections: [],
		});

		// An interrupted run does, to the same agent session only.
		await engine.exec(
			"UPDATE work_attempts SET outcome='expired' WHERE id='attempt'",
		);
		await end("resumed", "failed");
		await successor("other", "codex:other-session", 3);
		await expect(
			appendWorkAttemptSteps(db, {
				...runner,
				attemptId: "other",
				externalSessionKey: "codex:other-session",
				steps: [],
			}),
		).resolves.toEqual({
			accepted: 0,
			acceptedSeqs: [],
			pending: [],
			inspections: [],
		});
		await end("other", "failed");
		await successor("again", "codex:session", 4);
		const again = { ...runner, attemptId: "again" };
		const carried = await appendWorkAttemptSteps(db, { ...again, steps: [] });
		expect(carried.pending.map((message) => message.id)).toEqual([
			waiting!.id,
			unseen!.id,
		]);
		// Reporting them under the new Attempt settles them for good.
		await expect(
			appendWorkAttemptSteps(db, {
				...again,
				steps: [],
				appliedMessageIds: [waiting!.id, unseen!.id, update.id],
			}),
		).resolves.toEqual({
			accepted: 0,
			acceptedSeqs: [],
			pending: [],
			inspections: [],
		});
		expect(
			(await db.select().from(coreTable(db, workAttemptMessages))).filter(
				(message) => message.appliedAt === null,
			),
		).toMatchObject([{ id: update.id, attemptId: runner.attemptId }]);
	});

	it.each(["superseded", "wrong session"])(
		"refuses a report from a stale or foreign Attempt: %s",
		async (scenario) => {
			const { db, engine } = await fixture();
			await sendWorkAttemptMessage(db, {
				orgId: "org",
				workItemId: "work",
				kind: "stop",
				body: "",
				sender: owner,
				at: start,
			});
			let caller: typeof runner = runner;
			if (scenario === "wrong session")
				caller = { ...runner, sessionId: "other" };
			if (scenario === "superseded") {
				await engine.exec("DROP INDEX uniq_work_attempt_active");
				await db.insert(coreTable(db, workAttempts)).values({
					id: "successor",
					orgId: "org",
					workItemId: "work",
					executorType: "external_agent",
					executorId: "other",
					executorSessionId: "other-session",
					externalSessionKey: "codex:other",
					runtimeState: "running",
					attemptNumber: 2,
					startedAt: start,
					heartbeatAt: start,
					expiresAt: expiry,
				});
			}
			await expect(
				appendWorkAttemptSteps(db, { ...caller, steps: [step(0)] }),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
			expect(await db.select().from(coreTable(db, workAttemptSteps))).toEqual(
				[],
			);
			// The refused caller must not have collected the waiting stop.
			expect(
				await db.select().from(coreTable(db, workAttemptMessages)),
			).toMatchObject([{ deliveredAt: null }]);
		},
	);

	it("lists the newest Attempt by default and says whether it is live", async () => {
		const { db, engine } = await fixture();
		await appendWorkAttemptSteps(db, { ...runner, steps: [step(0, "first")] });
		const read = (attemptId?: string, at = during) =>
			listWorkAttemptSteps(db, {
				orgId: "org",
				workItemId: "work",
				attemptId,
				at,
			});
		await expect(read()).resolves.toMatchObject({
			attemptId: "attempt",
			live: true,
		});
		await expect(read(undefined, expiry)).resolves.toMatchObject({
			live: false,
		});
		await engine.exec(
			`UPDATE work_attempts SET runtime_state='finished', outcome='succeeded', finished_at='${during}'`,
		);
		await expect(read()).resolves.toMatchObject({ live: false });
		await expect(
			sendWorkAttemptMessage(db, {
				orgId: "org",
				workItemId: "work",
				kind: "follow_up",
				body: "Too late",
				sender: owner,
				at: during,
			}),
		).resolves.toBeNull();
		await db.insert(coreTable(db, workAttempts)).values({
			id: "second",
			orgId: "org",
			workItemId: "work",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session-2",
			externalSessionKey: "codex:session-2",
			runtimeState: "running",
			attemptNumber: 2,
			startedAt: during,
			heartbeatAt: during,
			expiresAt: expiry,
		});
		await expect(read()).resolves.toMatchObject({
			attemptId: "second",
			live: true,
			steps: [],
		});
		await expect(read("attempt")).resolves.toMatchObject({
			attemptId: "attempt",
			live: false,
			steps: [{ text: "first" }],
		});
		await expect(
			listWorkAttemptSteps(db, {
				orgId: "other",
				workItemId: "work",
				at: during,
			}),
		).resolves.toEqual({
			attemptId: null,
			live: false,
			outcome: null,
			steps: [],
			messages: [],
			earliestSeq: null,
			latestSeq: null,
			replayMode: "incremental",
			cursorReset: false,
			hasMore: false,
		});
		await expect(read("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("recovers from an invalid cursor with a bounded snapshot and supports snapshot mode", async () => {
		const { db } = await fixture();
		await appendWorkAttemptSteps(db, {
			...runner,
			steps: [0, 1, 2, 3, 4].map((seq) => ({
				seq,
				at: 1000 + seq,
				kind: "message" as const,
				text: `step ${seq}`,
			})),
			at: during,
		});

		const recovered = await listWorkAttemptSteps(db, {
			orgId: "org",
			workItemId: "work",
			afterSeq: 99,
			limit: 2,
			at: during,
		});
		expect(recovered.cursorReset).toBe(true);
		expect(recovered.replayMode).toBe("snapshot");
		expect(recovered.earliestSeq).toBe(0);
		expect(recovered.latestSeq).toBe(4);
		expect(recovered.hasMore).toBe(true);
		expect(recovered.steps.map((step) => step.seq)).toEqual([3, 4]);

		const snapshot = await listWorkAttemptSteps(db, {
			orgId: "org",
			workItemId: "work",
			mode: "snapshot",
			limit: 3,
			at: during,
		});
		expect(snapshot.cursorReset).toBe(false);
		expect(snapshot.replayMode).toBe("snapshot");
		expect(snapshot.hasMore).toBe(true);
		expect(snapshot.steps.map((step) => step.seq)).toEqual([2, 3, 4]);
	});

	it("treats a replaced or expired Attempt as no longer current and live", async () => {
		const { db, engine } = await fixture();
		await expect(
			isWorkAttemptCurrentAndLive(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: "attempt",
				at: during,
			}),
		).resolves.toBe(true);

		await expect(
			isWorkAttemptCurrentAndLive(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: "attempt",
				at: expiry,
			}),
		).resolves.toBe(false);

		await engine.exec(
			`UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='${during}' WHERE id='attempt'`,
		);
		await db.insert(coreTable(db, workAttempts)).values({
			id: "replacement",
			orgId: "org",
			workItemId: "work",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session-2",
			externalSessionKey: "codex:session-2",
			runtimeState: "running",
			attemptNumber: 2,
			startedAt: during,
			heartbeatAt: during,
			expiresAt: expiry,
		});
		await expect(
			isWorkAttemptCurrentAndLive(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: "attempt",
				at: during,
			}),
		).resolves.toBe(false);
		await expect(
			isWorkAttemptCurrentAndLive(db, {
				orgId: "org",
				workItemId: "work",
				attemptId: "replacement",
				at: during,
			}),
		).resolves.toBe(true);
	});
});
