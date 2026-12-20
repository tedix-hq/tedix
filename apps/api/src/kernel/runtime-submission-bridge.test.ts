import { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { admitSubmission } from "@tedix/db/queries/runtime-submissions/admission";
import { startAttempt } from "@tedix/db/queries/runtime-submissions/attempts";
import { requestSubmissionAbort } from "@tedix/db/queries/runtime-submissions/phase-transitions";
import {
	getSubmissionById,
	listAttemptsBySubmission,
} from "@tedix/db/queries/runtime-submissions/read-models";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	claimKernelExecutionPolicy,
	assertKernelExecutionPolicyClaim,
	KernelExecutionPolicyConflictError,
	kernelSubmissionId,
} from "./runtime-submission-bridge";
import {
	decideKernelRedrive,
	decideKernelSubmissionRecovery,
	decideTediSubmissionRecovery,
} from "./submission-recovery-decisions";
import {
	requeueTediSubmissionInPlace,
	type TediRequeueDeps,
} from "./tedi-submission-requeue";

describe("runtime-submission-bridge", () => {
	it("prevents retries and redrive from upgrading an observe-only claim", async () => {
		const { db } = executorDb();
		const args = {
			runId: "observe-run",
			organizationId: "org-1",
			conversationId: "conversation-1",
		};
		await claimKernelExecutionPolicy(db, {
			...args,
			executionPolicy: "observe_only",
		});
		const normal = { ...args, executionPolicy: "normal" } as const;

		await expect(claimKernelExecutionPolicy(db, normal)).rejects.toBeInstanceOf(
			KernelExecutionPolicyConflictError,
		);
		await expect(
			assertKernelExecutionPolicyClaim(db, normal),
		).rejects.toThrow();
		await assertKernelExecutionPolicyClaim(db, {
			...args,
			executionPolicy: "observe_only",
		});
	});

	it("rejects a legacy row whose ownership identity is missing", async () => {
		const { db, sqlite } = executorDb();
		const args = {
			runId: "anonymous-run",
			organizationId: "org-1",
			conversationId: "conversation-1",
		};
		await claimKernelExecutionPolicy(db, {
			...args,
			executionPolicy: "normal",
		});
		sqlite
			.prepare(
				"UPDATE runtime_submissions SET conversation_id = NULL WHERE id = ?",
			)
			.run(kernelSubmissionId(args.runId));
		await expect(
			assertKernelExecutionPolicyClaim(db, {
				...args,
				executionPolicy: "normal",
			}),
		).rejects.toThrow();
	});

	it("admits only one of two concurrent conflicting claims", async () => {
		const { db } = executorDb();
		const args = {
			runId: "race-run",
			organizationId: "org-1",
			conversationId: "conversation-1",
		};
		const outcomes = await Promise.allSettled([
			claimKernelExecutionPolicy(db, {
				...args,
				executionPolicy: "observe_only",
			}),
			claimKernelExecutionPolicy(db, { ...args, executionPolicy: "normal" }),
		]);
		expect(
			outcomes.filter((outcome) => outcome.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			outcomes.find((outcome) => outcome.status === "rejected")?.reason,
		).toBeInstanceOf(KernelExecutionPolicyConflictError);
	});
	describe("decideKernelSubmissionRecovery", () => {
		const now = Date.parse("2026-06-18T12:00:00Z");
		const lease = 15 * 60_000; // 15 min
		const silentParent = {
			runStatus: "running",
			lastSignalMs: now - lease - 60_000,
			nowMs: now,
			crashLeaseMs: lease,
		};

		it("keeps a silent delegated parent alive on fresh child evidence", () => {
			const input = {
				...silentParent,
				childRun: {
					status: "requires_approval",
					latestEventAt: new Date(now - 120_000).toISOString(),
				},
			};
			expect(decideKernelSubmissionRecovery(input)).toBeNull();
			expect(
				decideKernelSubmissionRecovery({
					...input,
					runStatus: "completed",
				}),
			).toBe("settled");
		});

		it("terminalizes a crashed run — running, silent past lease", () => {
			expect(
				decideKernelSubmissionRecovery({
					runStatus: "running",
					lastSignalMs: now - lease - 60_000,
					nowMs: now,
					crashLeaseMs: lease,
				}),
			).toBe("failed");
		});

		it("leaves a live running run (recent activity inside the lease)", () => {
			expect(
				decideKernelSubmissionRecovery({
					runStatus: "running",
					lastSignalMs: now - 60_000,
					nowMs: now,
					crashLeaseMs: lease,
				}),
			).toBeNull();
		});

		it("leaves a stale approval park alone until an operator aborts", () => {
			const parked = { ...silentParent, runStatus: "requires_approval" };
			expect(decideKernelSubmissionRecovery(parked)).toBeNull();
			expect(
				decideKernelSubmissionRecovery({
					...parked,
					abortRequestedAt: new Date(now).toISOString(),
				}),
			).toBe("canceled");
		});
	});

	describe("decideKernelRedrive", () => {
		const now = Date.parse("2026-06-18T12:00:00Z");
		const lease = 15 * 60_000;
		const beforeSideEffects = {
			runStatus: "running",
			kernelRoute: null,
			delegatedTediId: null,
			childRunId: null,
			lastSignalMs: now - lease - 60_000,
			nowMs: now,
			crashLeaseMs: lease,
		};

		it("redrives a crashed turn before routing or delegation", () => {
			expect(decideKernelRedrive(beforeSideEffects)).toBe("redrive");
		});

		it.each([
			["route recorded", { kernelRoute: "delegate_tedi" }],
			[
				"delegation dispatched",
				{ delegatedTediId: "tedi-1", childRunId: "run-child" },
			],
			["retry budget spent", { attemptCount: 2, maxRetry: 2 }],
			[
				"operator abort recorded",
				{ abortRequestedAt: new Date(now).toISOString() },
			],
		] as const)("refuses redrive when %s", (_reason, overrides) => {
			expect(decideKernelRedrive({ ...beforeSideEffects, ...overrides })).toBe(
				"failed",
			);
		});

		it.each([
			["is still live", { lastSignalMs: now - 60_000 }],
			["is parked for approval", { runStatus: "requires_approval" }],
		] as const)("leaves a turn that %s", (_reason, overrides) => {
			expect(
				decideKernelRedrive({ ...beforeSideEffects, ...overrides }),
			).toBeNull();
		});
	});

	describe("decideTediSubmissionRecovery", () => {
		const now = Date.parse("2026-06-18T12:00:00Z");
		const lease = 30 * 60_000;

		const abortRequestedAt = new Date(now).toISOString();
		const beforeInput = {
			terminalEventKind: null,
			phase: "admitted",
			inputAppliedAt: null,
			lastSignalMs: now - lease - 60_000,
			nowMs: now,
			crashLeaseMs: lease,
		} as const;

		it("settles a terminal event even when an abort was recorded", () => {
			expect(
				decideTediSubmissionRecovery({
					...beforeInput,
					terminalEventKind: "run.completed",
					abortRequestedAt,
				}),
			).toBe("settled");
		});

		it("leaves a live run alone until an operator aborts", () => {
			const live = { ...beforeInput, lastSignalMs: now - 60_000 };
			expect(decideTediSubmissionRecovery(live)).toBeNull();
			expect(decideTediSubmissionRecovery({ ...live, abortRequestedAt })).toBe(
				"canceled",
			);
		});

		it("requeues a crash with affirmative pre-input evidence", () => {
			expect(decideTediSubmissionRecovery(beforeInput)).toBe("requeue");
		});

		it.each([
			["legacy row with a NULL phase", { phase: null }],
			[
				"input already applied",
				{ inputAppliedAt: new Date(now - lease).toISOString() },
			],
			["provider already started", { phase: "provider_started" }],
			["retry budget spent", { attemptCount: 2, maxRetry: 2 }],
		] as const)("refuses requeue with %s", (_reason, overrides) => {
			expect(
				decideTediSubmissionRecovery({ ...beforeInput, ...overrides }),
			).toBe("failed");
		});
	});
});

// =============================================================================
// requeueTediSubmissionInPlace — the tedi requeue executor, run against a REAL
// in-memory SQLite via the production createDbClient path (the same
// node:sqlite facade pattern as kernel/plan-dependencies.test.ts), with the
// runtime dependencies (loadTedi / inject) faked. This proves the executor's
// ledger effects (latch, fenced settles, running row) end to end.
// =============================================================================

const EXECUTOR_DDL = `
CREATE TABLE runtime_submissions (
	id TEXT PRIMARY KEY NOT NULL,
	organization_id TEXT NOT NULL,
	subject_kind TEXT NOT NULL,
	subject_id TEXT NOT NULL,
	tedi_id TEXT,
	conversation_id TEXT,
	run_id TEXT,
	idempotency_key TEXT,
	source_kind TEXT NOT NULL,
	source_provider TEXT,
	source_delivery_id TEXT,
	status TEXT NOT NULL DEFAULT 'admitted',
	current_attempt_id TEXT,
	attempt_count INTEGER NOT NULL DEFAULT 0,
	runtime_backend TEXT,
	metadata TEXT,
	created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
	updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
	settled_at TEXT,
	timeout_at TEXT,
	phase TEXT,
	input_applied_at TEXT,
	abort_requested_at TEXT,
	max_retry INTEGER NOT NULL DEFAULT 10
);
CREATE UNIQUE INDEX uniq_runtime_submissions_delivery
	ON runtime_submissions (organization_id, source_provider, source_delivery_id);
CREATE TABLE runtime_submission_attempts (
	id TEXT PRIMARY KEY NOT NULL,
	submission_id TEXT NOT NULL,
	organization_id TEXT NOT NULL,
	attempt_no INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'started',
	runtime_backend TEXT,
	runtime_external_id TEXT,
	error TEXT,
	metadata TEXT,
	started_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
	heartbeat_at TEXT,
	completed_at TEXT
);
CREATE UNIQUE INDEX uniq_runtime_submission_attempts_no
	ON runtime_submission_attempts (submission_id, attempt_no);
CREATE TABLE tedi_runtime_events (
	id TEXT PRIMARY KEY NOT NULL,
	organization_id TEXT NOT NULL,
	tedi_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	conversation_id TEXT,
	run_id TEXT,
	payload TEXT,
	created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
`;

function executorDb(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(EXECUTOR_DDL);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

describe("requeueTediSubmissionInPlace (real sqlite + faked runtime deps)", () => {
	const ORG = "org-1";
	const TEDI = "tedi-1";
	const RUN_ID = `${TEDI}:mcp:turn-key-1`;
	const SUB_ID = `sub:${RUN_ID}`;

	async function seedRunningSubmission(
		db: DbClient,
		opts: { maxRetry?: number } = {},
	) {
		await admitSubmission(db, {
			id: SUB_ID,
			organizationId: ORG,
			subjectKind: "tedi",
			subjectId: TEDI,
			sourceKind: "tedi_message",
			tediId: TEDI,
			runId: RUN_ID,
			...(opts.maxRetry != null ? { maxRetry: opts.maxRetry } : {}),
		});
		return startAttempt(db, { submissionId: SUB_ID, organizationId: ORG });
	}

	function seedInputEvent(sqlite: DatabaseSync) {
		sqlite
			.prepare(
				`INSERT INTO tedi_runtime_events
				 (id, organization_id, tedi_id, kind, conversation_id, run_id, payload, created_at)
				 VALUES (?, ?, ?, 'message.received', 'alpha:main', ?, ?, '2026-07-01T00:00:00.000Z')`,
			)
			.run(
				`${RUN_ID}:0`,
				ORG,
				TEDI,
				RUN_ID,
				JSON.stringify({
					role: "user",
					content: "hello world",
					attachments: [
						{
							content: "abc",
							mimeType: "text/plain",
							type: "file",
							fileName: "a.txt",
						},
					],
					metadata: { voiceTranscript: "vt" },
				}),
			);
	}

	function fakeDeps(overrides: Partial<TediRequeueDeps> = {}): TediRequeueDeps {
		return {
			loadTedi: vi.fn(async () => ({
				id: TEDI,
				organizationId: ORG,
				slug: "alpha",
			})),
			inject: vi.fn(async () => ({ success: true })),
			...overrides,
		};
	}

	it("requeues in place: recovered attempt + same clientRequestId + stripped session; row stays running", async () => {
		const { db, sqlite } = executorDb();
		await seedRunningSubmission(db);
		seedInputEvent(sqlite);
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		const deps = fakeDeps();

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result.requeued).toBe(true);

		// The original input was re-injected under the SAME clientRequestId with
		// the ledger prefix stripped from the session key.
		expect(deps.inject).toHaveBeenCalledTimes(1);
		expect(deps.inject).toHaveBeenCalledWith({
			tedi: { slug: "alpha" },
			message: "hello world",
			session: "main",
			attachments: [
				{
					content: "abc",
					fileName: "a.txt",
					mimeType: "text/plain",
					type: "file",
				},
			],
			clientRequestId: "turn-key-1",
			metadata: { voiceTranscript: "vt" },
		});

		// In-place: same row, still running, with a monotonically appended
		// recovered attempt now owning the pointer — never a false terminal.
		const row = await getSubmissionById(db, SUB_ID, ORG);
		expect(row?.status).toBe("running");
		expect(row?.attemptCount).toBe(2);
		const attempts = await listAttemptsBySubmission(db, SUB_ID);
		expect(attempts.map((a) => a.status)).toEqual(["started", "recovered"]);
		expect(row?.currentAttemptId).toBe(attempts[1]?.id);
	});

	it("lost latch: the losing executor injects nothing and settles nothing", async () => {
		const { db, sqlite } = executorDb();
		const first = await seedRunningSubmission(db);
		seedInputEvent(sqlite);
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		// A racing executor already appended attemptNo 2 (pointer not repointed).
		sqlite
			.prepare(
				`INSERT INTO runtime_submission_attempts
				 (id, submission_id, organization_id, attempt_no, status)
				 VALUES ('att-racer', ?, ?, 2, 'recovered')`,
			)
			.run(SUB_ID, ORG);
		const deps = fakeDeps();

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result).toEqual({ requeued: false, reason: "lost_latch" });
		expect(deps.inject).not.toHaveBeenCalled();
		const row = await getSubmissionById(db, SUB_ID, ORG);
		expect(row?.status).toBe("running");
		expect(row?.currentAttemptId).toBe(first.attempt?.id);
	});

	it("abort pre-flight beats requeue: settles canceled through the attempt fence, no inject", async () => {
		const { db, sqlite } = executorDb();
		await seedRunningSubmission(db);
		seedInputEvent(sqlite);
		await requestSubmissionAbort(db, {
			submissionId: SUB_ID,
			organizationId: ORG,
			reason: "operator cancel",
		});
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		const deps = fakeDeps();

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result).toEqual({ requeued: false, reason: "aborted" });
		expect(deps.loadTedi).not.toHaveBeenCalled();
		expect(deps.inject).not.toHaveBeenCalled();
		const row = await getSubmissionById(db, SUB_ID, ORG);
		expect(row?.status).toBe("canceled");
		const attempts = await listAttemptsBySubmission(db, SUB_ID);
		expect(attempts[0]?.status).toBe("canceled");
	});

	it("budget re-check: a spent budget requeues nothing and settles nothing (next sweep fails it)", async () => {
		const { db, sqlite } = executorDb();
		await seedRunningSubmission(db, { maxRetry: 1 });
		seedInputEvent(sqlite);
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		const deps = fakeDeps();

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result).toEqual({ requeued: false, reason: "budget_spent" });
		expect(deps.inject).not.toHaveBeenCalled();
		expect((await getSubmissionById(db, SUB_ID, ORG))?.status).toBe("running");
	});

	it("settles failed without injecting into a cross-org tedi", async () => {
		const { db, sqlite } = executorDb();
		await seedRunningSubmission(db);
		seedInputEvent(sqlite);
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		// getTediById is not org-scoped — a cross-org tedi must be rejected.
		const deps = fakeDeps({
			loadTedi: vi.fn(async () => ({
				id: TEDI,
				organizationId: "org-OTHER",
				slug: "alpha",
			})),
		});

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result).toEqual({ requeued: false, reason: "tedi_missing" });
		expect(deps.inject).not.toHaveBeenCalled();
		expect((await getSubmissionById(db, SUB_ID, ORG))?.status).toBe("failed");
	});

	it("inject failure: settles failed against the NEWLY created attempt (fence holds)", async () => {
		const { db, sqlite } = executorDb();
		await seedRunningSubmission(db);
		seedInputEvent(sqlite);
		const submission = await getSubmissionById(db, SUB_ID, ORG);
		if (!submission) throw new Error("seed failed");
		const deps = fakeDeps({
			inject: vi.fn(async () => ({
				success: false,
				error: "gateway 503",
			})),
		});

		const result = await requeueTediSubmissionInPlace(db, deps, {
			submission,
			organizationId: ORG,
		});
		expect(result).toEqual({ requeued: false, reason: "inject_failed" });
		const row = await getSubmissionById(db, SUB_ID, ORG);
		expect(row?.status).toBe("failed");
		const attempts = await listAttemptsBySubmission(db, SUB_ID);
		expect(attempts.map((a) => a.status)).toEqual(["started", "failed"]);
		expect(attempts[1]?.error).toBe("gateway 503");
	});
});
