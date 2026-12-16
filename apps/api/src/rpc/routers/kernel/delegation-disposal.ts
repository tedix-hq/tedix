import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { DelegationFyiSchema } from "@tedix/api-contract/schemas/work-activity";
import {
	recordDelegationFyi,
	readDelegationFyi,
} from "@tedix/db/queries/work-items/delegation-autonomy";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { completeWorkItem } from "@tedix/db/queries/work-items/work-item-complete";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { readChildRunResultAndLiveness } from "./child-run-reads";
import {
	type DelegatedStopClassification,
	type DeclaredDelegationOutcome,
	type DelegationBlocker,
	delegationVerifyCommand,
	VERIFICATION_MISSING_STOP_REASON,
} from "./delegated-stop";
import { HOME_DELEGATION_REVIEW_SOURCE } from "./delegation-approver";
import { isWorkstationDispatchedRunRow } from "./delegation-dispatch-staleness";
import {
	errorMessage,
	isTerminalHomeRunStatus,
	nonNullRecord,
	numberFromPayload,
	stringFromPayload,
} from "./runtime-shared";
import {
	delegationCompletionProofBody,
	delegationFeedSentence,
	delegationProofTranscriptPreview,
	extractDelegationProofRefs,
	readDelegatedChildSteeringProof,
	type DelegationFeedOutcome,
	type DelegationProofRefs,
	type DelegationRequiredProofKind,
	type DelegationSteeringProofRefs,
} from "./delegation-proof";
import {
	resolveDelegationWorkItemId,
	surfaceUnblockedDependents,
	type KernelChildEnqueue,
} from "./delegation-work-item";

/**
 * Map a delegation failure string to the operator-facing reason and the recovery
 * ladder for it. Kept pure so the discrimination is testable without a db.
 *
 * The three cases are genuinely different systems to go look at:
 * `dispatch_never_landed` means the inject never reached the runtime and the
 * child never heard about the work at all; `dispatch_timeout` means the child
 * accepted and then published nothing; anything else is an in-loop failure the
 * child itself reported.
 */
export function classifyDelegationFailureRecovery(
	delegationError: string | null | undefined,
): {
	failureReason:
		| "dispatch_never_landed"
		| "dispatch_timeout"
		| "delegation_failed";
	recoveryHints: Array<
		| "redispatch_same_work_order"
		| "require_durable_proof_ref"
		| "reroute_to_home"
		| "verify_dispatch_ledger"
		| "verify_runtime_liveness"
	>;
} {
	if (delegationError?.startsWith("dispatch_never_landed:")) {
		return {
			failureReason: "dispatch_never_landed",
			recoveryHints: ["redispatch_same_work_order", "verify_dispatch_ledger"],
		};
	}
	if (delegationError?.startsWith("dispatch_timeout:")) {
		return {
			failureReason: "dispatch_timeout",
			recoveryHints: ["redispatch_same_work_order", "verify_runtime_liveness"],
		};
	}
	return {
		failureReason: "delegation_failed",
		recoveryHints: ["redispatch_same_work_order", "reroute_to_home"],
	};
}

/**
 * Deterministic id for a delegation's terminal disposition comment.
 *
 * The id must be stable for one ATTEMPT (so a racing second reconcile of the
 * same attempt writes no duplicate row) yet distinct ACROSS attempts. Keying it
 * on status alone made a genuine second failure indistinguishable from a
 * duplicate write, so `onConflictDoNothing` silently dropped it while the
 * attempt failure reason and retry count changed underneath.
 *
 * Attempt 0 keeps the historical id so existing rows still match.
 */
export function delegationTerminalCommentId(
	workItemId: string,
	childRunStatus: string,
	retryCount = 0,
): string {
	const base = `${workItemId}:terminal:${childRunStatus}`;
	return retryCount > 0 ? `${base}:${retryCount}` : base;
}

/**
 * The disposition a terminal delegation mapped its Work Item to — returned so
 * the operator-facing completion message can disclose the proof verdict
 * instead of silently disagreeing with the Work-Item ledger. Deterministic
 * over (childRunStatus, proof); returned even when the underlying writes were
 * already applied by an earlier reconcile (idempotent re-derivation).
 */
export type DelegationRecoveryHint =
	| "redispatch_same_work_order"
	| "require_durable_proof_ref"
	| "reroute_to_home"
	| "verify_dispatch_ledger"
	| "verify_runtime_liveness";

export type DelegationAttemptResult = {
	outcome: "succeeded" | "failed" | "cancelled";
	workItemDisposition: "accepted" | "completed" | "cancelled";
	failureReason:
		| "completed_without_proof"
		| "unverified_execution_evidence"
		| "delegation_failed"
		| "dispatch_timeout"
		| "dispatch_never_landed"
		| "partial_result"
		| "stopped_without_output"
		| "blocked"
		| "delegation_cancelled"
		| null;
	retryable: boolean;
	hasProof: boolean;
	evidenceState: DelegationProofRefs["evidenceState"];
	/**
	 * The machine-recoverable hints written onto the settled attempt. Home
	 * consumes `reroute_to_home` (re-route to a tedi that has the capability, or
	 * ask the person for the missing piece) and `redispatch_same_work_order`
	 * (one retry after a transient failure) for a blocked child.
	 */
	recoveryHints: DelegationRecoveryHint[];
	/** What stopped a blocked child before it could do the work, as data. */
	blocker: DelegationBlocker | null;
};

/** The tedi's own `Outcome: <code>` first line; the headline already says it. */
const DECLARED_OUTCOME_LINE = /^\s*Outcome:\s*[a-z_]+\s*/i;

/** The failed-child reading of `disposeDelegationWorkItem`, kept pure. */
function readFailedChildDisposition(input: {
	childStop: DelegatedStopClassification | null;
	delegationError: string | null;
	tediName: string;
	taskTitle: string;
}): {
	outcome: "failed";
	releaseReason: string;
	failureReason:
		| "delegation_failed"
		| "dispatch_timeout"
		| "dispatch_never_landed"
		| "partial_result"
		| "stopped_without_output";
	recoveryHints: DelegationRecoveryHint[];
	retryable: true;
	feedOutcome: DelegationFeedOutcome;
	body: string;
} {
	const { tediName, taskTitle } = input;
	const stop = input.childStop;
	const releaseReason =
		stop?.outcome === "partial"
			? "delegation_partial_result"
			: stop && !stop.output
				? "delegation_stopped_without_output"
				: "delegation_failed";
	let failureReason:
		| "delegation_failed"
		| "dispatch_timeout"
		| "dispatch_never_landed"
		| "partial_result"
		| "stopped_without_output";
	let recoveryHints: DelegationRecoveryHint[];
	// The stale-net dispatch path routes its no-events timeout through
	// here with a `dispatch_timeout:`-prefixed error — discriminate it so
	// recovery re-checks runtime liveness rather than assuming an in-loop
	// failure.
	if (stop?.outcome === "partial") {
		failureReason = "partial_result";
		recoveryHints = ["redispatch_same_work_order", "require_durable_proof_ref"];
	} else if (stop?.output) {
		failureReason = "delegation_failed";
		recoveryHints = ["redispatch_same_work_order"];
	} else if (stop) {
		failureReason = "stopped_without_output";
		recoveryHints = ["redispatch_same_work_order"];
	} else {
		({ failureReason, recoveryHints } = classifyDelegationFailureRecovery(
			input.delegationError,
		));
	}
	const feedOutcome: DelegationFeedOutcome =
		stop?.outcome === "partial"
			? "partial"
			: stop && !stop.output
				? "no_output"
				: failureReason === "dispatch_never_landed"
					? "never_dispatched"
					: "failed";
	const headline = delegationFeedSentence(feedOutcome, tediName, taskTitle);
	// The stop reason stays in metadata (childStopReason); the
	// default detail only repeats the headline.
	const detail =
		stop?.detail && stop.detail !== "The tedi reported a partial result"
			? ` ${stop.detail.replace(/[.\s]+$/, "")}.`
			: "";
	const body =
		stop?.outcome === "partial"
			? `${headline}${detail} It stays open so it can be continued or sent again with fresh proof.`
			: stop?.output
				? `${headline}${detail} ${delegationProofTranscriptPreview(stop.output)}`
				: stop
					? `${headline}${detail} Nothing was delivered, so it needs to be sent again with a smaller scope or a larger budget.`
					: failureReason === "dispatch_never_landed"
						? `${headline} ${tediName} never received it, so this is not their failure. Reason: ${input.delegationError ?? "unknown error"}.`
						: `${headline} Reason: ${input.delegationError ?? "unknown error"}. Home can send it to another tedi, or ${tediName} can try again another way.`;
	return {
		outcome: "failed",
		releaseReason,
		failureReason,
		recoveryHints,
		retryable: true,
		feedOutcome,
		body,
	};
}

/** Settle the exact tedi Attempt from the task/runtime outcome, then complete Home wrappers.
 * Result references remain telemetry; neither proof qualification nor evidence persistence is a prerequisite.
 */
export async function disposeDelegationWorkItem(
	context: BaseContext,
	input: {
		childRunId: string;
		childRunStatus: TediRunStatus;
		createdAt: string;
		delegatedTediId: string;
		delegationError: string | null;
		/** Runtime stop classification: `partial` (output before the stop) or `failed` (marker only). */
		childStop?: DelegatedStopClassification | null;
		/** Decoded only from the latest final assistant, never synthesized evidence. */
		declaredOutcome?: DeclaredDelegationOutcome | null;
		organizationId: string;
		proof: DelegationProofRefs;
		steeringProof?: DelegationSteeringProofRefs | null;
		workItemId: string;
	},
): Promise<DelegationAttemptResult | null> {
	let outcome: "succeeded" | "failed" | "cancelled";
	let workItemDisposition: "accepted" | "completed" | "cancelled" = "accepted";
	let body: string;
	let releaseReason: string;
	// Record task/runtime failures independently from result references. Failed
	// Attempts leave accepted Work Items available for another attempt.
	let failureReason:
		| "completed_without_proof"
		| "unverified_execution_evidence"
		| "delegation_failed"
		| "dispatch_timeout"
		| "dispatch_never_landed"
		| "partial_result"
		| "stopped_without_output"
		| "blocked"
		| "delegation_cancelled"
		| undefined;
	let retryable = false;
	let recoveryHints: DelegationRecoveryHint[] = [];
	let canonicalWorkItemReuse = false;
	let homeCreatedDelegationWrapper = false;
	let taskTitle = "Delegated work";
	let tediName = "The tedi";
	let feedOutcome: DelegationFeedOutcome;
	let requiredProofKind: DelegationRequiredProofKind = null;
	try {
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.delegatedTediId,
			input.organizationId,
		);
		if (tedi?.name?.trim()) tediName = tedi.name.trim();
	} catch (error) {
		console.warn("[kernelRuntime] delegated tedi name lookup failed", {
			delegatedTediId: input.delegatedTediId,
			error: errorMessage(error),
		});
	}
	try {
		const existingItem = await getWorkItemById(context.db, input.workItemId);
		const existingMetadata = nonNullRecord(existingItem?.metadata);
		taskTitle = existingItem?.title ?? taskTitle;
		homeCreatedDelegationWrapper = Boolean(
			existingItem &&
			((existingMetadata?.source === "kernelRuntime.directDelegation" &&
				existingMetadata.childRunId === input.childRunId) ||
				existingMetadata?.source === HOME_DELEGATION_REVIEW_SOURCE),
		);
		canonicalWorkItemReuse = existingMetadata?.canonicalWorkItemReuse === true;
		requiredProofKind =
			existingMetadata?.requiredProofKind === "code" ||
			existingMetadata?.requiredProofKind === "terminal_execution"
				? existingMetadata.requiredProofKind
				: null;
	} catch (error) {
		console.warn(
			"[kernelRuntime] delegated Work Item reuse lookup failed (fail-soft)",
			{
				workItemId: input.workItemId,
				childRunId: input.childRunId,
				error: errorMessage(error),
			},
		);
	}
	const proofMetadata = {
		childRunId: input.childRunId,
		childRunStatus: input.childRunStatus,
		declaredOutcome: input.declaredOutcome ?? null,
		childStopReason: input.childStop?.stopReason ?? null,
		childStopOutcome: input.childStop?.outcome ?? null,
		childStopDetail: input.childStop?.detail ?? null,
		repoCommitSha: input.proof.repoCommitSha,
		prRef: input.proof.prRef,
		rationaleRef: input.proof.rationaleRef,
		artifactRefs: input.proof.artifactRefs,
		terminalExecutionSucceeded: input.proof.terminalExecutionSucceeded,
		hasProof: input.proof.hasProof,
		evidenceState: input.proof.evidenceState,
		requiredProofKind,
		transcriptPreview: delegationProofTranscriptPreview(input.proof.transcript),
		...(input.steeringProof
			? {
					steeringProof: {
						childRunId: input.steeringProof.childRunId,
						childRunStatus: input.steeringProof.status,
						childRunLatestEventAt: input.steeringProof.latestEventAt,
						childRunLatestEventKind: input.steeringProof.latestEventKind,
						childRunTerminalAt: input.steeringProof.terminalAt,
						hasProof: input.steeringProof.hasProof,
						transcriptPreview: delegationProofTranscriptPreview(
							input.steeringProof.transcript,
						),
					},
				}
			: {}),
		source: "kernelRuntime.directDelegation",
	};

	const verificationMissing =
		input.childStop?.stopReason === VERIFICATION_MISSING_STOP_REASON;
	const blocker = input.childStop?.blocker ?? null;
	switch (input.childRunStatus) {
		case "completed":
		case "failed":
			if (!blocker) {
				// fall through to the status-specific readings below
			} else {
				// The child could not start: a structured blocker, not a failed
				// attempt at the work. The hint tells Home what to do next —
				// re-route (or ask the person) for a missing repository, access or
				// capability; one more try for a transient fault.
				outcome = "failed";
				releaseReason = "delegation_blocked";
				failureReason = "blocked";
				retryable = true;
				recoveryHints =
					blocker.kind === "transient"
						? ["redispatch_same_work_order"]
						: ["reroute_to_home"];
				feedOutcome = "blocked";
				body = `${delegationFeedSentence(feedOutcome, tediName, taskTitle)} What is missing: ${blocker.detail.replace(/[.\s]+$/, "")}. Home re-routes it, retries once, or asks for the missing piece.`;
				break;
			}
			if (input.childRunStatus === "failed") {
				({
					outcome,
					releaseReason,
					failureReason,
					recoveryHints,
					retryable,
					feedOutcome,
					body,
				} = readFailedChildDisposition({
					childStop: input.childStop ?? null,
					delegationError: input.delegationError,
					tediName,
					taskTitle,
				}));
				break;
			}
			if (
				input.declaredOutcome === "failed" ||
				input.declaredOutcome === "needs_follow_up" ||
				(input.childStop && !verificationMissing)
			) {
				outcome = "failed";
				releaseReason = "delegation_reported_non_completion";
				failureReason =
					input.declaredOutcome === "needs_follow_up" ||
					input.childStop?.outcome === "partial"
						? "partial_result"
						: input.childStop && !input.childStop.output
							? "stopped_without_output"
							: "delegation_failed";
				retryable = true;
				recoveryHints = ["redispatch_same_work_order"];
				feedOutcome =
					failureReason === "partial_result"
						? "partial"
						: failureReason === "stopped_without_output"
							? "no_output"
							: "failed";
				body = `${delegationFeedSentence(feedOutcome, tediName, taskTitle)} It stays open so it can be continued or sent again. ${delegationProofTranscriptPreview(input.proof.transcript)?.replace(DECLARED_OUTCOME_LINE, "") || "The child-run trace has the reported reason."}`;
			} else if (verificationMissing) {
				// The work order carried a verify command and the child's final
				// report has no `Verification output:` section: a success claim that
				// was never re-run against the operator's reproduction, so it can
				// leave the live failure in place. Partial, not done — whatever
				// proof refs the transcript holds.
				outcome = "failed";
				releaseReason = "delegation_verification_missing";
				failureReason = "partial_result";
				retryable = true;
				recoveryHints = [
					"redispatch_same_work_order",
					"require_durable_proof_ref",
				];
				feedOutcome = "unverified";
				body = `${delegationFeedSentence(feedOutcome, tediName, taskTitle)} Reason: ${input.childStop?.detail ?? "verification output missing"}. Re-run the exact check where the work was done, quote its output under “Verification output:”, then complete it again.`;
			} else {
				outcome = "succeeded";
				releaseReason = "delegation_completed";
				feedOutcome = "succeeded";
				body = delegationCompletionProofBody({
					childRunId: input.childRunId,
					proof: input.proof,
				});
			}
			break;
		case "canceled":
			outcome = "cancelled";
			feedOutcome = "cancelled";
			workItemDisposition = canonicalWorkItemReuse ? "accepted" : "cancelled";
			releaseReason = canonicalWorkItemReuse
				? "delegation_cancelled_canonical_reuse"
				: "delegation_cancelled";
			failureReason = canonicalWorkItemReuse
				? undefined
				: "delegation_cancelled";
			retryable = canonicalWorkItemReuse;
			recoveryHints = canonicalWorkItemReuse
				? ["redispatch_same_work_order"]
				: [];
			body = input.steeringProof?.hasProof
				? `Delegated tedi assignment was cancelled. Latest steering evidence: ${
						delegationProofTranscriptPreview(input.steeringProof.transcript) ??
						"see steering proof metadata"
					}`
				: canonicalWorkItemReuse
					? "Delegated tedi assignment was cancelled; the canonical Work Item was returned to accepted for another claim."
					: "Delegated tedi assignment was cancelled.";
			break;
		default:
			return null;
	}
	const result: DelegationAttemptResult = {
		outcome,
		workItemDisposition,
		failureReason: failureReason ?? null,
		retryable,
		hasProof: input.proof.hasProof,
		evidenceState: input.proof.evidenceState,
		recoveryHints,
		blocker,
	};
	const canonicalProofRef =
		input.proof.repoCommitSha ??
		input.proof.prRef ??
		input.proof.artifactRefs[0] ??
		input.proof.rationaleRef ??
		`child-run:${input.childRunId}`;
	let retryCount = 0;
	let attemptLeaseExpired = false;
	let autonomyClass: string | undefined;
	let homeRunId: string | undefined;
	try {
		const attempts = (
			await listWorkItemAttempts(context.db, {
				orgId: input.organizationId,
				workItemId: input.workItemId,
				limit: 100,
			})
		).data;
		const attempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				["running", "waiting", "retrying"].includes(candidate.runtimeState),
		);
		const settledSucceededAttempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				candidate.runtimeState === "finished" &&
				candidate.outcome === "succeeded",
		);
		// The lease sweeper retires an attempt whose 5-minute lease elapsed
		// without a heartbeat, and heartbeats are read-driven: a child that
		// finishes while nobody reads the run set reaches terminal reconcile
		// with its attempt already `expired`. That attempt is still this exact
		// child run and executor, so it remains the settlement fence. Without
		// it, a completed child could never complete its Home wrapper and a
		// failed child never recorded its failure.
		const expiredAttempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				candidate.runtimeState === "expired",
		);
		const delegationAttempt =
			attempt ?? settledSucceededAttempt ?? expiredAttempt;
		autonomyClass = stringFromPayload(
			nonNullRecord(delegationAttempt?.metadata)?.autonomyClass,
		);
		homeRunId = stringFromPayload(
			nonNullRecord(delegationAttempt?.metadata)?.homeRunId,
		);
		attemptLeaseExpired = Boolean(
			!attempt && !settledSucceededAttempt && expiredAttempt,
		);
		canonicalWorkItemReuse ||=
			nonNullRecord(delegationAttempt?.metadata)?.canonicalWorkItemReuse ===
			true;
		if (input.childRunStatus === "canceled" && canonicalWorkItemReuse) {
			workItemDisposition = "accepted";
			releaseReason = "delegation_cancelled_canonical_reuse";
			failureReason = undefined;
			retryable = true;
			recoveryHints = ["redispatch_same_work_order"];
			body =
				"Delegated tedi assignment was cancelled; the canonical Work Item was returned to accepted for another claim.";
			result.workItemDisposition = "accepted";
			result.failureReason = null;
			result.retryable = true;
		}
		retryCount =
			numberFromPayload(
				nonNullRecord(delegationAttempt?.metadata)?.retryCount,
			) ?? 0;
		// Completion cannot be inferred from evidence belonging to another executor or run.
		if (outcome === "succeeded" && !delegationAttempt) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Delegation settlement requires the exact active, previously succeeded, or lease-expired attempt fence",
			});
		}

		if (attempt) {
			try {
				await settleWorkItemAttempt(context.db, {
					orgId: input.organizationId,
					workItemId: input.workItemId,
					attemptId: attempt.id,
					executor: { type: "tedi", id: input.delegatedTediId },
					outcome,
					summary: body,
					metadata: toJsonRecord({
						...proofMetadata,
						feedSentence: delegationFeedSentence(
							feedOutcome,
							tediName,
							taskTitle,
						),
						proof: canonicalProofRef,
						failureReason,
						retryable,
						recoveryHints,
						retryCount,
						releaseReason,
					}),
					settledAt: input.createdAt,
				});
			} catch (error) {
				const latestAttempt = (
					await listWorkItemAttempts(context.db, {
						orgId: input.organizationId,
						workItemId: input.workItemId,
						limit: 100,
					})
				).data.find(
					(candidate) =>
						candidate.id === attempt.id &&
						candidate.executorType === "tedi" &&
						candidate.executorId === input.delegatedTediId,
				);
				const settledAsRequired =
					outcome === "succeeded"
						? latestAttempt?.runtimeState === "finished" &&
							latestAttempt.outcome === "succeeded"
						: latestAttempt?.outcome === outcome;
				if (!settledAsRequired) {
					throw error;
				}
			}
		}
		if (outcome === "succeeded" && homeCreatedDelegationWrapper) {
			// Settled means done: result references remain in Attempt metadata,
			// and evidence storage does not stand between settlement and completion
			// (decisions/minimal-gates-over-pre-proof.md).
			const current = await getWorkItemById(context.db, input.workItemId);
			if (current?.disposition === "accepted") {
				try {
					await completeWorkItem(context.db, {
						orgId: input.organizationId,
						workItemId: input.workItemId,
						actor: { type: "system", id: "home" },
						completedAt: input.createdAt,
					});
				} catch (error) {
					const latest = await getWorkItemById(context.db, input.workItemId);
					if (latest?.disposition !== "completed") throw error;
				}
				workItemDisposition = "completed";
				result.workItemDisposition = "completed";
			} else if (current?.disposition === "completed") {
				workItemDisposition = "completed";
				result.workItemDisposition = "completed";
			} else {
				throw baseErrorConstructors.CONFLICT({
					message:
						"Home delegation settled but the Work Item is not completable",
				});
			}
		}
		if (outcome === "cancelled" && !canonicalWorkItemReuse) {
			const current = await getWorkItemById(context.db, input.workItemId);
			if (current?.disposition !== "cancelled") {
				await cancelWorkItem(context.db, {
					orgId: input.organizationId,
					workItemId: input.workItemId,
					actor: { type: "tedi", id: input.delegatedTediId },
					reason: releaseReason,
					cancelledAt: input.createdAt,
				});
			}
		}
	} catch (error) {
		if (outcome === "succeeded") throw error;
		console.warn("[kernelRuntime] disposeDelegationWorkItem failed", {
			workItemId: input.workItemId,
			childRunId: input.childRunId,
			error: errorMessage(error),
		});
	}
	try {
		await addWorkItemCommentIfAbsent(context.db, {
			id: delegationTerminalCommentId(
				input.workItemId,
				input.childRunStatus,
				retryCount,
			),
			workItemId: input.workItemId,
			orgId: input.organizationId,
			authorType: "tedi",
			authorId: input.delegatedTediId,
			body,
			metadata: toJsonRecord({
				...proofMetadata,
				failureReason,
				retryable,
				recoveryHints,
				retryCount,
				attemptLeaseExpired,
			}),
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] delegation terminal comment failed", {
			workItemId: input.workItemId,
			childRunId: input.childRunId,
			error: errorMessage(error),
		});
	}
	// Successful Home wrappers return only after fenced settlement and canonical
	// completion have converged; failures are not inferred from missing references.
	if (autonomyClass && homeRunId) {
		const fyiEvent = await readDelegationFyi(context.db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			childRunId: input.childRunId,
		});
		const fyi = DelegationFyiSchema.safeParse(fyiEvent?.payload.delegationFyi);
		await recordDelegationFyi(context.db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			at: input.createdAt,
			fyi: {
				...(fyi.success
					? fyi.data
					: {
							classId: autonomyClass,
							homeRunId,
							childRunId: input.childRunId,
							tediId: input.delegatedTediId,
							tediName,
							task: taskTitle,
						}),
				outcome: input.childRunStatus,
			},
		});
	}
	return result;
}

/**
 * Release a canceled direct delegation immediately, before child terminal
 * telemetry necessarily arrives. Reused canonical work returns to `accepted`;
 * the run-scoped wrapper is terminal `cancelled`. The exact active attempt is
 * the fence, and attempt settlement closes execution authority atomically.
 */
export async function releaseCanceledDelegationWorkItem(
	context: BaseContext,
	input: {
		createdAt: string;
		row: KernelRuntimeRun;
	},
): Promise<void> {
	if (!input.row.childRunId || !input.row.delegatedTediId) return;
	const workItemId = await resolveDelegationWorkItemId(context, input.row);
	if (!workItemId) return;
	try {
		const item = await getWorkItemById(context.db, workItemId);
		if (!item || item.orgId !== input.row.organizationId) return;
		const attempt = (
			await listWorkItemAttempts(context.db, {
				orgId: input.row.organizationId,
				workItemId,
			})
		).data.find(
			(candidate) =>
				candidate.runId === input.row.childRunId &&
				["running", "waiting", "retrying"].includes(candidate.runtimeState),
		);
		if (!attempt) return;
		await settleWorkItemAttempt(context.db, {
			orgId: input.row.organizationId,
			workItemId,
			attemptId: attempt.id,
			executor: { type: "tedi", id: input.row.delegatedTediId },
			outcome: "cancelled",
			summary: "Home cancelled delegation",
			settledAt: input.createdAt,
		});
	} catch (error) {
		console.warn(
			"[kernelRuntime] canceled delegation Work Item release failed (fail-soft)",
			{
				workItemId,
				childRunId: input.row.childRunId,
				error: errorMessage(error),
			},
		);
	}
}

export async function disposeTerminalDirectDelegationWorkItem(
	context: BaseContext,
	input: {
		createdAt: string;
		metadata: Record<string, unknown>;
		preview: string | null;
		row: KernelRuntimeRun;
		run: HomeRun;
	},
	deps?: { enqueue?: KernelChildEnqueue },
): Promise<DelegationAttemptResult | null> {
	if (!input.row.delegatedTediId || !input.row.childRunId) return null;
	if (!isTerminalHomeRunStatus(input.run.status)) return null;
	const terminalWorkItemId = await resolveDelegationWorkItemId(
		context,
		input.row,
	);
	if (!terminalWorkItemId) return null;
	const result =
		input.run.status !== "canceled"
			? await readChildRunResultAndLiveness(context, {
					tediId: input.row.delegatedTediId,
					runId: input.row.childRunId,
					organizationId: input.row.organizationId,
					includeMappedWorkstationRun: isWorkstationDispatchedRunRow(input.row),
					verifyCommand: delegationVerifyCommand(input.metadata),
				})
			: {
					transcript: null,
					liveness: null,
					stopReason: null,
					stop: null,
					declaredOutcome: null,
					readAvailable: true,
				};
	// An unavailable task result is not an ordinary answer without a declaration.
	// Retry reconciliation rather than manufacturing success from runtime termination.
	if (input.run.status === "completed" && result.readAvailable === false) {
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message:
				"Delegated task outcome is unavailable; retry the authoritative child result read",
		});
	}

	const proof = extractDelegationProofRefs({
		metadata: input.metadata,
		transcript: result.transcript,
		liveness: result.liveness,
		stopReason: result.stopReason,
	});
	const steeringProof = await readDelegatedChildSteeringProof(context, {
		delegatedTediId: input.row.delegatedTediId,
		metadata: input.metadata,
		organizationId: input.row.organizationId,
		row: input.row,
	});
	const failure = nonNullRecord(input.metadata.delegationFailure);
	const delegationError =
		stringFromPayload(failure?.error) ??
		stringFromPayload(failure?.reason) ??
		input.preview ??
		null;
	const disposition = await disposeDelegationWorkItem(context, {
		childRunId: input.row.childRunId,
		childRunStatus: input.run.status,
		childStop: result.stop,
		declaredOutcome: result.declaredOutcome,
		createdAt: input.createdAt,
		delegatedTediId: input.row.delegatedTediId,
		delegationError,
		organizationId: input.row.organizationId,
		proof,
		steeringProof,
		workItemId: terminalWorkItemId,
	});
	await surfaceUnblockedDependents(
		context,
		{
			blockerWorkItemId: terminalWorkItemId,
			organizationId: input.row.organizationId,
			createdAt: input.createdAt,
		},
		deps,
	);
	return disposition;
}
