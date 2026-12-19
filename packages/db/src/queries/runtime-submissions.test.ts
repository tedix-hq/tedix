import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	admitSubmission,
	type AdmitSubmissionArgs,
} from "./runtime-submissions/admission";
import {
	buildStartFirstAttemptStatements,
	reopenSubmissionForOperatorRestart,
	startAttempt,
} from "./runtime-submissions/attempts";
import {
	advanceSubmissionPhase,
	requestSubmissionAbort,
	stampInputApplied,
} from "./runtime-submissions/phase-transitions";
import {
	getSubmissionById,
	listAttemptsBySubmission,
	listPendingReservedSubmissions,
} from "./runtime-submissions/read-models";
import { settleSubmission } from "./runtime-submissions/settlement";

const key = { submissionId: "sub:turn", organizationId: "org-1" };
const admission = {
	id: key.submissionId,
	organizationId: key.organizationId,
	subjectKind: "tedi",
	subjectId: "tedi-1",
	sourceKind: "tedi_message",
} satisfies AdmitSubmissionArgs;

async function setup(options: Pick<AdmitSubmissionArgs, "maxRetry"> = {}) {
	const sqlite = createMigratedSqlite();
	onTestFinished(() => sqlite.close());
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizations).values({
		id: key.organizationId,
		name: "Org",
		slug: "org",
	});
	await admitSubmission(db, { ...admission, ...options });
	return {
		db,
		sqlite,
		read: () => getSubmissionById(db, key.submissionId, key.organizationId),
		attempts: () => listAttemptsBySubmission(db, key.submissionId),
	};
}

async function openAttempt(db: DbClient, recovered = false) {
	const { attempt } = await startAttempt(db, { ...key, recovered });
	if (!attempt) throw new Error("Expected an attempt to open");
	return attempt;
}

it("a competing first-attempt batch cannot claim an attempt number it did not insert", async () => {
	const { db, sqlite, read, attempts } = await setup();
	// A competing writer inserted attempt 1 but has not updated the parent yet.
	sqlite
		.prepare(
			`INSERT INTO runtime_submission_attempts
			 (id, submission_id, organization_id, attempt_no)
			 VALUES ('winner', ?, ?, 1)`,
		)
		.run(key.submissionId, key.organizationId);

	await db.batch([
		...buildStartFirstAttemptStatements(db, { ...key, attemptId: "loser" }),
	]);

	expect(await read()).toMatchObject({
		status: "admitted",
		currentAttemptId: null,
		attemptCount: 0,
	});
	expect(await attempts()).toEqual([expect.objectContaining({ id: "winner" })]);
});

it("a recovery that loses the attempt insert leaves the original pointer in place", async () => {
	const { db, sqlite, read } = await setup();
	const original = await openAttempt(db);
	sqlite
		.prepare(
			`INSERT INTO runtime_submission_attempts
			 (id, submission_id, organization_id, attempt_no, status)
			 VALUES ('winner', ?, ?, 2, 'recovered')`,
		)
		.run(key.submissionId, key.organizationId);

	const loser = await startAttempt(db, { ...key, recovered: true });
	expect(loser.attempt).toBeUndefined();
	expect((await read())?.currentAttemptId).toBe(original.id);
});

it("recovery preserves the journal and budget, and only the current attempt can settle", async () => {
	const { db, read, attempts } = await setup({ maxRetry: 2 });
	const original = await openAttempt(db);
	const recovered = await openAttempt(db, true);

	const stale = await settleSubmission(db, {
		...key,
		outcome: "failed",
		attemptId: original.id,
		error: "stale original",
	});
	expect(stale.settled).toBe(false);
	expect(await admitSubmission(db, admission)).toMatchObject({
		status: "running",
		currentAttemptId: recovered.id,
		attemptCount: 2,
		maxRetry: 2,
		phase: "admitted",
		inputAppliedAt: null,
	});
	expect(await attempts()).toEqual([
		expect.objectContaining({ attemptNo: 1, status: "started", error: null }),
		expect.objectContaining({ attemptNo: 2, status: "recovered", error: null }),
	]);

	const settled = await settleSubmission(db, {
		...key,
		outcome: "failed",
		attemptId: recovered.id,
		error: "recovered turn failed",
	});
	expect(settled.settled).toBe(true);
	expect(await attempts()).toEqual([
		expect.objectContaining({ id: original.id, status: "started" }),
		expect.objectContaining({
			id: recovered.id,
			status: "failed",
			error: "recovered turn failed",
		}),
	]);
	expect(
		(await startAttempt(db, { ...key, recovered: true })).submission,
	).toBeUndefined();
	expect(await read()).toMatchObject({ status: "failed", phase: "committed" });
});

it("a repeated phase event and input receipt leave the recovery journal intact", async () => {
	const { db, read } = await setup();
	await openAttempt(db);
	const phase = { ...key, phase: "provider_started" } as const;
	const appliedAtIso = "2026-01-01T00:00:00.000Z";
	await advanceSubmissionPhase(db, phase);
	await stampInputApplied(db, { ...key, appliedAtIso });

	expect(await advanceSubmissionPhase(db, phase)).toEqual({ advanced: false });
	await stampInputApplied(db, {
		...key,
		appliedAtIso: "2026-01-02T00:00:00.000Z",
	});
	expect(await read()).toMatchObject({
		phase: phase.phase,
		inputAppliedAt: appliedAtIso,
	});
});

it("the reserved sweep finishes the recorded outcome after refusing a stale attempt and an abort", async () => {
	const { db, sqlite, read, attempts } = await setup();
	const original = await openAttempt(db);
	const recovered = await openAttempt(db, true);
	sqlite
		.prepare(
			`UPDATE runtime_submissions
			 SET status = 'reserved', metadata = ?, updated_at = '2000-01-01T00:00:00.000Z'
			 WHERE id = ?`,
		)
		.run(JSON.stringify({ reservedOutcome: "settled" }), key.submissionId);
	const pending = () =>
		listPendingReservedSubmissions(db, key.organizationId, "2026-01-01");
	expect(await pending()).toEqual([
		expect.objectContaining({ id: key.submissionId }),
	]);

	const stale = await settleSubmission(db, {
		...key,
		outcome: "failed",
		attemptId: original.id,
		error: "stale helper",
	});
	expect(stale.settled).toBe(false);
	expect((await requestSubmissionAbort(db, key)).requested).toBe(false);
	expect(await read()).toMatchObject({
		status: "reserved",
		abortRequestedAt: null,
	});

	const sweep = await settleSubmission(db, { ...key, outcome: "failed" });
	expect(sweep).toMatchObject({
		settled: true,
		submission: { status: "settled" },
	});
	expect(await attempts()).toEqual([
		expect.objectContaining({
			id: original.id,
			status: "started",
			error: null,
		}),
		expect.objectContaining({
			id: recovered.id,
			status: "settled",
			error: null,
		}),
	]);
	expect(await pending()).toEqual([]);
});

it("an unfenced settle uses the attempt that became current after its first read", async () => {
	const { db, sqlite, read, attempts } = await setup();
	const original = await openAttempt(db);
	let inserted = false;
	const interposed = new Proxy(db, {
		get(target, prop) {
			// Repoint after settle's initial read, just before its first write.
			if (prop === "update" && !inserted) {
				inserted = true;
				sqlite
					.prepare(
						`INSERT INTO runtime_submission_attempts
						 (id, submission_id, organization_id, attempt_no, status)
						 VALUES ('replacement', ?, ?, 2, 'recovered')`,
					)
					.run(key.submissionId, key.organizationId);
				sqlite
					.prepare(
						`UPDATE runtime_submissions
						 SET current_attempt_id = 'replacement', attempt_count = 2
						 WHERE id = ?`,
					)
					.run(key.submissionId);
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

	await settleSubmission(interposed, { ...key, outcome: "settled" });
	expect((await read())?.currentAttemptId).toBe("replacement");
	expect(await attempts()).toEqual([
		expect.objectContaining({ id: original.id, status: "started" }),
		expect.objectContaining({ id: "replacement", status: "settled" }),
	]);
});

it("a restart supersedes an active attempt, fences its epoch, and deduplicates after cancellation", async () => {
	const { db, read, attempts } = await setup();
	const original = await openAttempt(db);
	const restart = { ...key, restartId: "restart-1", executionEpoch: 1 };
	const { attempt } = await reopenSubmissionForOperatorRestart(db, restart);
	if (!attempt) throw new Error("Expected a restarted attempt");

	const stale = await settleSubmission(db, {
		...key,
		outcome: "failed",
		expectedWorkflowExecutionEpoch: 0,
	});
	expect(stale.settled).toBe(false);
	const canceled = await settleSubmission(db, {
		...key,
		outcome: "canceled",
		expectedWorkflowExecutionEpoch: restart.executionEpoch,
	});
	expect(canceled.settled).toBe(true);
	expect(await reopenSubmissionForOperatorRestart(db, restart)).toMatchObject({
		reopened: false,
		alreadyRunning: true,
	});
	expect((await read())?.status).toBe("canceled");
	expect(await attempts()).toEqual([
		expect.objectContaining({ id: original.id, status: "canceled" }),
		expect.objectContaining({ id: attempt.id, status: "canceled" }),
	]);
});

it("repairs a legacy restart stranded before its attempt was appended", async () => {
	const { db, sqlite, read } = await setup();
	await openAttempt(db);
	await settleSubmission(db, { ...key, outcome: "settled" });
	// The restart reset the parent but never appended its replacement attempt.
	sqlite
		.prepare(
			`UPDATE runtime_submissions
			 SET status = 'admitted', current_attempt_id = NULL, settled_at = NULL, phase = 'admitted'
			 WHERE id = ?`,
		)
		.run(key.submissionId);

	const recovered = await reopenSubmissionForOperatorRestart(db, key);
	expect(recovered.attempt).toMatchObject({ attemptNo: 2 });
	expect(await read()).toMatchObject({
		status: "running",
		currentAttemptId: recovered.attempt?.id,
	});
});

it("completion wins over a durable abort, and restart clears the old intent", async () => {
	const { db, read, attempts } = await setup();
	const original = await openAttempt(db);
	const requestedAtIso = "2026-07-01T00:00:00.000Z";
	const { requested } = await requestSubmissionAbort(db, {
		...key,
		requestedAtIso,
		reason: "operator cancel",
	});
	expect(requested).toBe(true);
	const replay = await requestSubmissionAbort(db, {
		...key,
		requestedAtIso: "2026-07-02T00:00:00.000Z",
		reason: "retry cancel",
	});
	expect(replay.requested).toBe(false);

	await settleSubmission(db, { ...key, outcome: "settled" });
	const completed = await read();
	expect(completed).toMatchObject({
		status: "settled",
		settledAt: expect.any(String),
		abortRequestedAt: requestedAtIso,
		metadata: { abortReason: "operator cancel" },
	});
	const lateAbort = await settleSubmission(db, { ...key, outcome: "canceled" });
	expect(lateAbort.settled).toBe(false);
	expect(await read()).toEqual(completed);

	await reopenSubmissionForOperatorRestart(db, key);
	expect(await read()).toMatchObject({
		status: "running",
		abortRequestedAt: null,
	});
	expect(await reopenSubmissionForOperatorRestart(db, key)).toMatchObject({
		reopened: false,
		alreadyRunning: true,
	});
	expect(await attempts()).toEqual([
		expect.objectContaining({ id: original.id, status: "settled" }),
		expect.objectContaining({ attemptNo: 2, status: "started" }),
	]);
});

it("does not record abort intent after a submission has settled", async () => {
	const { db, read } = await setup();
	await settleSubmission(db, { ...key, outcome: "settled" });

	expect((await requestSubmissionAbort(db, key)).requested).toBe(false);
	expect((await read())?.abortRequestedAt).toBeNull();
});
