/**
 * Kernel ↔ runtime-submission bridge.
 *
 * Threads the durable submission ledger (`@tedix/db` runtime-submissions) into
 * the kernel Home turn lifecycle: a submission is admitted + a first attempt
 * opened when a kernel run row is created, and settled exactly-once when the run
 * reaches a terminal status — via turn-work completion or kernel-do
 * reconciliation. Both settle sites are idempotent (the submission's own
 * conditional-update guard), mirroring the run-row `WHERE status="running"`
 * guard. Settlement telemetry remains additive and fail-soft. The execution
 * policy claim is different: it is an authority boundary and deliberately
 * fails closed before any turn effect.
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import { getKernelRunForRecovery } from "@tedix/db/queries/kernel-do-storage";
import { insertKernelRuntimeEventIfAbsent } from "@tedix/db/queries/kernel-runtime-events/writes";
import { type NewKernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import type { OpenKernelRuntimeTurnParams } from "@tedix/db/queries/kernel-run-turns";
import { admitSubmission } from "@tedix/db/queries/runtime-submissions/admission";
import {
	reopenSubmissionForOperatorRestart,
	startAttempt,
} from "@tedix/db/queries/runtime-submissions/attempts";
import { requestSubmissionAbort } from "@tedix/db/queries/runtime-submissions/phase-transitions";
import {
	getSubmissionById,
	type RuntimeSubmission,
} from "@tedix/db/queries/runtime-submissions/read-models";
import {
	reopenUnstartedSubmission,
	type SubmissionSettleOutcome,
	settleSubmission,
} from "@tedix/db/queries/runtime-submissions/settlement";
import type { TediRuntimeBackend } from "@tedix/db/schema";
import type { KernelExecutionPolicy } from "@tedix/api-contract/schemas/kernel-runtime";

/** One submission per kernel run; a deterministic id keeps admit/settle idempotent. */
export function kernelSubmissionId(runId: string): string {
	return `sub:${runId}`;
}

function storedExecutionPolicy(
	submission: RuntimeSubmission,
): KernelExecutionPolicy {
	const metadata = submission.metadata;
	if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
		const policy = (metadata as Record<string, unknown>).executionPolicy;
		if (policy === "normal" || policy === "observe_only") return policy;
		if (policy !== undefined)
			throw new Error("Malformed kernel execution policy claim");
	}
	return "normal";
}

/** The idempotency key is already bound to a different identity or policy. */
export class KernelExecutionPolicyConflictError extends Error {
	constructor() {
		super(
			"Kernel submission identity or execution policy conflicts with its immutable claim",
		);
		this.name = "KernelExecutionPolicyConflictError";
	}
}

/** Atomic, fail-closed authority claim made before Home performs effects. */
export async function claimKernelExecutionPolicy(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		conversationId: string;
		idempotencyKey?: string | null;
		delegatedTediId?: string | null;
		executionPolicy: KernelExecutionPolicy;
	},
): Promise<RuntimeSubmission> {
	let submission = await admitSubmission(db, {
		id: kernelSubmissionId(args.runId),
		organizationId: args.organizationId,
		subjectKind: "kernel",
		subjectId: `kernel:${args.organizationId}`,
		sourceKind: "home",
		conversationId: args.conversationId,
		runId: args.runId,
		idempotencyKey: args.idempotencyKey ?? args.runId,
		tediId: args.delegatedTediId ?? null,
		metadata: { executionPolicy: args.executionPolicy },
	});
	if (
		submission.status === "failed" &&
		submission.metadata?.endedBeforeStart === true
	)
		submission =
			(await reopenUnstartedSubmission(db, {
				submissionId: submission.id,
				organizationId: args.organizationId,
			})) ?? submission;
	const matches =
		submission.organizationId === args.organizationId &&
		submission.subjectKind === "kernel" &&
		submission.subjectId === `kernel:${args.organizationId}` &&
		submission.sourceKind === "home" &&
		submission.conversationId === args.conversationId &&
		submission.runId === args.runId &&
		submission.idempotencyKey === (args.idempotencyKey ?? args.runId) &&
		(submission.tediId ?? null) === (args.delegatedTediId ?? null) &&
		storedExecutionPolicy(submission) === args.executionPolicy;
	if (!matches) throw new KernelExecutionPolicyConflictError();
	return submission;
}

/**
 * A request that failed after its claim and before it wrote a run leaves a
 * record nothing else will ever end. Close it here. Fail-soft: the request's
 * own error is what the caller must see.
 */
export async function endUnstartedKernelClaim(
	db: DbClient,
	args: { runId: string; organizationId: string },
): Promise<void> {
	try {
		if (
			await getKernelRunForRecovery(db, {
				id: args.runId,
				organizationId: args.organizationId,
			})
		)
			return;
		await settleSubmission(db, {
			submissionId: kernelSubmissionId(args.runId),
			organizationId: args.organizationId,
			outcome: "failed",
			metadata: { endedBeforeStart: true },
		});
	} catch (error) {
		console.warn("[kernel] unstarted claim close failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
	}
}

export async function assertKernelExecutionPolicyClaim(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		conversationId: string;
		executionPolicy: KernelExecutionPolicy;
	},
): Promise<void> {
	const submission = await getSubmissionById(
		db,
		kernelSubmissionId(args.runId),
		args.organizationId,
	);
	if (
		!submission ||
		submission.organizationId !== args.organizationId ||
		submission.subjectKind !== "kernel" ||
		submission.subjectId !== `kernel:${args.organizationId}` ||
		submission.sourceKind !== "home" ||
		submission.conversationId !== args.conversationId ||
		submission.runId !== args.runId ||
		submission.idempotencyKey !== args.runId ||
		(submission.tediId ?? null) !== null ||
		storedExecutionPolicy(submission) !== args.executionPolicy
	) {
		throw new Error("Kernel execution policy claim is missing or conflicting");
	}
}

/**
 * Map a terminal kernel run status to a submission outcome. Non-terminal
 * statuses (running / queued / requires_approval) return null — the submission
 * stays in-flight until the run actually completes.
 */
export function kernelRunStatusToSubmissionOutcome(
	status: string,
): SubmissionSettleOutcome | null {
	if (status === "completed") return "settled";
	if (status === "failed") return "failed";
	if (status === "canceled") return "canceled";
	return null;
}

function submissionEventId(
	organizationId: string,
	kind: string,
	conversationId: string,
	runId: string,
): string {
	return [
		"home",
		organizationId,
		"event",
		kind,
		conversationId,
		runId,
		"submission",
	].join(":");
}

function submissionAdmittedEvent(args: {
	runId: string;
	organizationId: string;
	conversationId: string;
	createdAt?: string;
}): NewKernelRuntimeEvent {
	return {
		id: submissionEventId(
			args.organizationId,
			"submission.admitted",
			args.conversationId,
			args.runId,
		),
		organizationId: args.organizationId,
		kind: "submission.admitted",
		conversationId: args.conversationId,
		runId: args.runId,
		payload: { submissionId: kernelSubmissionId(args.runId) },
		runtimeExternalId: args.runId,
		createdAt: args.createdAt ?? new Date().toISOString(),
	};
}

/**
 * The first attempt and `submission.admitted` receipt of a run whose
 * submission `claimKernelExecutionPolicy` has just admitted, for the turn-start
 * batch (`openKernelRuntimeTurn`). `null` when the submission was already
 * attempted (a re-sent run) or belongs to another run: the caller then takes
 * {@link recordKernelSubmissionStarted}.
 */
export function kernelFirstAttemptBatch(args: {
	runId: string;
	organizationId: string;
	conversationId: string;
	createdAt?: string;
	admitted: RuntimeSubmission;
}): OpenKernelRuntimeTurnParams["submission"] {
	const submissionId = kernelSubmissionId(args.runId);
	if (
		args.admitted.id !== submissionId ||
		args.admitted.attemptCount !== 0 ||
		args.admitted.status !== "admitted"
	)
		return null;
	return {
		attempt: {
			submissionId,
			organizationId: args.organizationId,
			attemptId: crypto.randomUUID(),
		},
		admittedEvent: submissionAdmittedEvent(args),
	};
}

/**
 * Admit a submission + open its first attempt for a freshly created kernel run.
 * Idempotent: a re-sent run (same runId) returns the existing submission and
 * does not bump the attempt counter.
 */
export async function recordKernelSubmissionStarted(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		conversationId: string;
		idempotencyKey?: string | null;
		delegatedTediId?: string | null;
		createdAt?: string;
		/**
		 * The submission `claimKernelExecutionPolicy` already admitted for this
		 * run; skips the re-admit round trip when its id matches.
		 */
		admitted?: RuntimeSubmission;
	},
): Promise<void> {
	try {
		const submissionId = kernelSubmissionId(args.runId);
		const submission =
			args.admitted?.id === submissionId
				? args.admitted
				: await admitSubmission(db, {
						id: submissionId,
						organizationId: args.organizationId,
						subjectKind: "kernel",
						subjectId: `kernel:${args.organizationId}`,
						sourceKind: "home",
						conversationId: args.conversationId,
						runId: args.runId,
						idempotencyKey: args.idempotencyKey ?? args.runId,
						tediId: args.delegatedTediId ?? null,
					});
		// Open the first attempt only on the initial admit. A re-sent run returns
		// the existing submission (already running, attemptCount ≥ 1) → skip.
		if (submission.attemptCount === 0 && submission.status === "admitted") {
			await startAttempt(db, {
				submissionId,
				organizationId: args.organizationId,
			});
		}
		await insertKernelRuntimeEventIfAbsent(db, submissionAdmittedEvent(args));
	} catch (error) {
		console.warn("[kernel] submission admit failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
	}
}

/**
 * Settle a kernel submission exactly-once and emit the terminal ledger event
 * only on the transition that actually settled it.
 */
export async function settleKernelSubmission(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		conversationId: string;
		outcome: SubmissionSettleOutcome;
		/** Optional attempt-ownership fence (see settleSubmission). */
		attemptId?: string | null;
		error?: string | null;
	},
): Promise<void> {
	try {
		const submissionId = kernelSubmissionId(args.runId);
		const result = await settleSubmission(db, {
			submissionId,
			organizationId: args.organizationId,
			outcome: args.outcome,
			...(args.attemptId != null ? { attemptId: args.attemptId } : {}),
			error: args.error ?? null,
		});
		// The deterministic receipt is also a read-repair target: the submission
		// transition can commit while the following event insert fails. A later
		// same-outcome settle must be allowed to retry that idempotent insert, while
		// a conflicting terminal outcome remains inert.
		if (!result.settled && result.submission?.status !== args.outcome) return;
		await insertKernelRuntimeEventIfAbsent(db, {
			id: submissionEventId(
				args.organizationId,
				"submission.settled",
				args.conversationId,
				args.runId,
			),
			organizationId: args.organizationId,
			kind: "submission.settled",
			conversationId: args.conversationId,
			runId: args.runId,
			payload: { submissionId, outcome: args.outcome },
			runtimeExternalId: args.runId,
			createdAt: new Date().toISOString(),
		});
	} catch (error) {
		console.warn("[kernel] submission settle failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
	}
}

// =============================================================================
// Tedi subject — same ledger, persisted from the cognitive-runtime event choke
// point (`insertRuntimeEvent`). The tedi runtime reports lifecycle as events
// (no runs table), so admit fires on run.started and settle on a terminal run
// event kind.
// =============================================================================

/** Map a terminal tedi run event kind (not a status) to a submission outcome. */
export function runEventKindToSubmissionOutcome(
	kind: string,
): SubmissionSettleOutcome | null {
	if (kind === "run.completed") return "settled";
	if (kind === "run.failed") return "failed";
	if (kind === "run.canceled") return "canceled";
	return null;
}

/**
 * Admit a submission + open its first attempt for a tedi run (subject = the
 * named tedi). Idempotent on the deterministic `sub:<runId>` id; fail-soft.
 * The `runtime_submissions` row is the record — no `submission.*` events are
 * emitted into the tedi conversation ledger (that surface is transcript, and
 * the kernel-only readRunEvents endpoint does not read tedi events).
 *
 * Recovery-hardening #2: this admit sets neither `maxRetry` (rides the schema
 * default of 10 — `runtime_submissions.max_retry`, cross-file DEP: add the
 * column + ALTER) nor `inputAppliedAt` (by definition post-admit: stamped once,
 * server-side, on the first `run.started` at the cognitive-runtime event choke
 * point — cross-file DEP: `stampInputApplied` + the `input_applied_at` column).
 */
export async function recordTediSubmissionStarted(
	db: DbClient,
	args: {
		tediId: string;
		runId: string;
		organizationId: string;
		conversationId?: string | null;
		runtimeBackend?: TediRuntimeBackend | null;
		restartId?: string;
		executionEpoch?: number;
		/** Defaults to a tedi chat turn; skill dispatch passes "skill_workflow". */
		sourceKind?: "tedi_message" | "skill_workflow";
	},
): Promise<void> {
	try {
		const submissionId = kernelSubmissionId(args.runId);
		// Stamp a 15-minute observer ceiling for tedi subjects. This matches
		// KERNEL_CRASH_LEASE_MS (15 min) and is set once at first admission —
		// idempotent re-admits return the existing row without overwriting timeoutAt.
		// Cross-file dependency: AdmitSubmissionArgs must include `timeoutAt?:
		// string | null` (runtime-submissions/admission.ts) and the
		// D1 ALTER must be applied before this deploy.
		const timeoutAt = new Date(Date.now() + 15 * 60_000).toISOString();
		const submission = await admitSubmission(db, {
			id: submissionId,
			organizationId: args.organizationId,
			subjectKind: "tedi",
			subjectId: args.tediId,
			sourceKind: args.sourceKind ?? "tedi_message",
			tediId: args.tediId,
			conversationId: args.conversationId ?? null,
			runId: args.runId,
			idempotencyKey: args.runId,
			runtimeBackend: args.runtimeBackend ?? null,
			timeoutAt,
			metadata:
				args.restartId && args.executionEpoch != null
					? {
							workflowRestartId: args.restartId,
							workflowExecutionEpoch: args.executionEpoch,
						}
					: null,
		});
		if (submission.attemptCount === 0 && submission.status === "admitted") {
			await startAttempt(db, {
				submissionId,
				organizationId: args.organizationId,
				runtimeBackend: args.runtimeBackend ?? null,
				metadata:
					args.restartId && args.executionEpoch != null
						? {
								kind: "operator_restart_ledger_repair",
								workflowRestartId: args.restartId,
								workflowExecutionEpoch: args.executionEpoch,
							}
						: null,
			});
		}
	} catch (error) {
		console.warn("[tedi] submission admit failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
	}
}

/** Settle a tedi submission exactly-once on a terminal run event. Fail-soft. */
export async function settleTediSubmission(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		outcome: SubmissionSettleOutcome;
		/** Optional attempt-ownership fence (see settleSubmission). */
		attemptId?: string | null;
		error?: string | null;
		/** Optional workflow restart epoch fence (see settleSubmission). */
		expectedWorkflowExecutionEpoch?: number;
	},
): Promise<void> {
	try {
		await settleSubmission(db, {
			submissionId: kernelSubmissionId(args.runId),
			organizationId: args.organizationId,
			outcome: args.outcome,
			...(args.attemptId != null ? { attemptId: args.attemptId } : {}),
			error: args.error ?? null,
			expectedWorkflowExecutionEpoch: args.expectedWorkflowExecutionEpoch,
		});
	} catch (error) {
		console.warn("[tedi] submission settle failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
	}
}

/** A pre-engine workflow admission marker is recoverable, not terminal truth. */
export function isPendingSkillWorkflowAdmission(input: {
	status: string;
	error?: string | null;
}): boolean {
	return (
		input.status === "failed" &&
		(input.error?.startsWith("WORKFLOW_ADMISSION_PENDING:") === true ||
			input.error?.startsWith("WORKFLOW_ADMISSION_CREATE_FAILED:") === true)
	);
}

/**
 * Reopen a terminal skill-workflow submission after Cloudflare confirms a
 * native restart. The previous terminal attempt is preserved and a new attempt
 * is appended under CAS, so run and submission lifecycle truth stay aligned.
 */
export async function restartTediSubmissionAttempt(
	db: DbClient,
	args: {
		runId: string;
		organizationId: string;
		tediId: string;
		restartId: string;
		executionEpoch: number;
		runtimeBackend?: TediRuntimeBackend | null;
	},
): Promise<{ restarted: boolean; alreadyRunning: boolean }> {
	let result = await reopenSubmissionForOperatorRestart(db, {
		submissionId: kernelSubmissionId(args.runId),
		organizationId: args.organizationId,
		restartId: args.restartId,
		executionEpoch: args.executionEpoch,
		runtimeBackend: args.runtimeBackend ?? null,
		runtimeExternalId: args.runId,
		timeoutAt: new Date(Date.now() + 15 * 60_000).toISOString(),
	});
	if (!result.submission) {
		// Legacy/fail-soft admissions may have no ledger row. Repair that gap after
		// the engine accepted the restart so a later status poll can settle it.
		await recordTediSubmissionStarted(db, {
			tediId: args.tediId,
			runId: args.runId,
			organizationId: args.organizationId,
			runtimeBackend: args.runtimeBackend ?? null,
			sourceKind: "skill_workflow",
			restartId: args.restartId,
			executionEpoch: args.executionEpoch,
		});
		const repaired = await getSubmissionById(
			db,
			kernelSubmissionId(args.runId),
			args.organizationId,
		);
		result = {
			reopened: false,
			alreadyRunning:
				repaired?.status === "admitted" || repaired?.status === "running",
			submission: repaired,
			attempt: undefined,
		};
	}
	return {
		restarted: result.reopened,
		alreadyRunning: result.alreadyRunning,
	};
}

/**
 * Durably stamp operator abort intent on a run's submission.
 * Fail-soft: a ledger failure never throws into a cancel path — the stamp is
 * additive intent, not the cancel itself.
 */
export async function requestRunAbort(
	db: DbClient,
	args: { runId: string; organizationId: string; reason?: string | null },
): Promise<{ requested: boolean }> {
	try {
		const result = await requestSubmissionAbort(db, {
			submissionId: kernelSubmissionId(args.runId),
			organizationId: args.organizationId,
			reason: args.reason ?? null,
		});
		return { requested: result.requested };
	} catch (error) {
		console.warn("[kernel] submission abort stamp failed", {
			runId: args.runId,
			exception: safeExceptionTopology(error),
		});
		return { requested: false };
	}
}
