import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { PendingWorkReview } from "@tedix/api-contract/schemas/work-item-verification";
import {
	readCreditStop,
	taskCreditStopGuidance,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { DelegatedStopClassification } from "./delegated-stop";
import type { DelegationBlocker } from "./delegation-blocker";
import {
	type DeclaredDelegationOutcome,
	stripDelegationOutcome,
} from "./delegation-outcome";
import { VERIFICATION_MISSING_STOP_REASON } from "./delegation-verification";
import {
	delegationCompletionProofBody,
	delegationFeedSentence,
	delegationProofTranscriptPreview,
	type DelegationFeedOutcome,
	type DelegationProofRefs,
	type DelegationSteeringProofRefs,
} from "./delegation-proof";

export type DelegationRecoveryHint =
	| "redispatch_same_work_order"
	| "require_durable_proof_ref"
	| "reroute_to_home"
	| "verify_dispatch_ledger"
	| "verify_runtime_liveness";

export type DelegationAttemptResult = {
	handedToRunner?: true;
	/** With `handedToRunner`: the cloud publisher tries first. */
	cloudPublishing?: true;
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
	/** Machine-recoverable hints written onto the settled attempt. */
	recoveryHints: DelegationRecoveryHint[];
	/** What stopped a blocked child before it could do the work, as data. */
	blocker: DelegationBlocker | null;
	/** The result is handed in, and its Work stays open until this passes. */
	pendingReview?: PendingWorkReview;
	answerForEarlierTaskText?: true;
};

type DispatchFailureReason =
	| "dispatch_never_landed"
	| "dispatch_timeout"
	| "delegation_failed";

/**
 * A dispatch that never landed needs a ledger check. A child that accepted
 * but published nothing needs a liveness check. Other errors come from the
 * work itself and can be routed back to Home.
 */
export function classifyDelegationFailureRecovery(
	delegationError: string | null | undefined,
): {
	failureReason: DispatchFailureReason;
	recoveryHints: DelegationRecoveryHint[];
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

type TerminalDisposition = Omit<
	DelegationAttemptResult,
	"hasProof" | "evidenceState" | "failureReason"
> & {
	failureReason:
		| NonNullable<DelegationAttemptResult["failureReason"]>
		| undefined;
	releaseReason: string;
	feedOutcome: DelegationFeedOutcome;
	body: string;
};

/** The tedi's own `Outcome: <code>` first line; the headline already says it. */
const DECLARED_OUTCOME_LINE = /^\s*Outcome:\s*[a-z_]+\s*/i;

/** Readers of a run's text keep at most this much of it. */
const ANSWER_LIMIT = 4_000;
const ANSWER_CUT = "\n\nThis answer was longer. Only its start is shown here.";

/** The tedi's final message as people read it, or null when it left none. */
export function delegatedAnswer(
	message: string | null | undefined,
): string | null {
	const answer = message && stripDelegationOutcome(message).trim();
	if (!answer || answer.toLowerCase() === "empty_assistant_message")
		return null;
	return answer.length > ANSWER_LIMIT
		? `${answer.slice(0, ANSWER_LIMIT - ANSWER_CUT.length)}${ANSWER_CUT}`
		: answer;
}

function readFailedChildDisposition(input: {
	childStop: DelegatedStopClassification | null;
	delegationError: string | null;
	tediName: string;
	taskTitle: string;
}): Pick<
	TerminalDisposition,
	"releaseReason" | "failureReason" | "recoveryHints" | "feedOutcome" | "body"
> {
	const { tediName, taskTitle } = input;
	const stop = input.childStop;
	const releaseReason =
		stop?.outcome === "partial"
			? "delegation_partial_result"
			: stop && !stop.output
				? "delegation_stopped_without_output"
				: "delegation_failed";
	let failureReason:
		| DispatchFailureReason
		| "partial_result"
		| "stopped_without_output";
	let recoveryHints: DelegationRecoveryHint[];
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
	const reason =
		input.delegationError?.replace(/[.\s]+$/, "") || "unknown error";
	// The refusal carries a code and amounts; a Work comment shows neither, and
	// another tedi would be refused the same way.
	const creditStop = readCreditStop(input.delegationError);
	// The stop reason stays in metadata; the default detail repeats the headline.
	const detail =
		stop?.detail && stop.detail !== "The tedi reported a partial result"
			? ` ${stop.detail.replace(/[.\s]+$/, "")}.`
			: "";
	const body =
		creditStop && stop?.outcome !== "partial"
			? `${headline} ${taskCreditStopGuidance(creditStop.code)}`
			: stop?.outcome === "partial"
				? `${headline}${detail} It stays open so it can be continued or sent again with fresh proof.`
				: stop?.output
					? `${headline}${detail} ${delegationProofTranscriptPreview(stop.output)}`
					: stop
						? `${headline}${detail} Nothing was delivered, so it needs to be sent again with a smaller scope or a larger budget.`
						: failureReason === "dispatch_never_landed"
							? `${headline} ${tediName} never received it, so this is not their failure. Reason: ${reason}.`
							: `${headline} Reason: ${reason}. Home can send it to another tedi, or ${tediName} can try again another way.`;
	return { releaseReason, failureReason, recoveryHints, feedOutcome, body };
}

export function classifyTerminalDelegation(input: {
	childRunId: string;
	childRunStatus: TediRunStatus;
	childStop?: DelegatedStopClassification | null;
	declaredOutcome?: DeclaredDelegationOutcome | null;
	delegationError: string | null;
	proof: DelegationProofRefs;
	steeringProof?: DelegationSteeringProofRefs | null;
	canonicalWorkItemReuse: boolean;
	tediName: string;
	taskTitle: string;
	/** The answer to save on the Work; null leaves it with the chat that asked. */
	answer: string | null;
}): TerminalDisposition | null {
	const { blocker = null } = input.childStop ?? {};
	const { tediName, taskTitle, canonicalWorkItemReuse } = input;
	if (input.childRunStatus === "canceled") {
		return {
			outcome: "cancelled",
			workItemDisposition: canonicalWorkItemReuse ? "accepted" : "cancelled",
			releaseReason: canonicalWorkItemReuse
				? "delegation_cancelled_canonical_reuse"
				: "delegation_cancelled",
			failureReason: canonicalWorkItemReuse
				? undefined
				: "delegation_cancelled",
			retryable: canonicalWorkItemReuse,
			recoveryHints: canonicalWorkItemReuse
				? ["redispatch_same_work_order"]
				: [],
			feedOutcome: "cancelled",
			body: input.steeringProof?.hasProof
				? `Delegated tedi assignment was cancelled. Latest steering evidence: ${
						delegationProofTranscriptPreview(input.steeringProof.transcript) ??
						"see steering proof metadata"
					}`
				: canonicalWorkItemReuse
					? "Delegated tedi assignment was cancelled; the canonical Work Item was returned to accepted for another claim."
					: "Delegated tedi assignment was cancelled.",
			blocker,
		};
	}
	if (
		input.childRunStatus !== "completed" &&
		input.childRunStatus !== "failed"
	) {
		return null;
	}

	const failed = {
		outcome: "failed",
		workItemDisposition: "accepted",
		retryable: true,
		blocker,
	} as const;
	if (blocker) {
		return {
			...failed,
			releaseReason: "delegation_blocked",
			failureReason: "blocked",
			recoveryHints:
				blocker.kind === "transient"
					? ["redispatch_same_work_order"]
					: ["reroute_to_home"],
			feedOutcome: "blocked",
			body: `${delegationFeedSentence("blocked", tediName, taskTitle)} What is missing: ${blocker.detail.replace(/[.\s]+$/, "")}. Home re-routes it, retries once, or asks for the missing piece.`,
		};
	}
	if (input.childRunStatus === "failed") {
		return {
			...failed,
			...readFailedChildDisposition({
				childStop: input.childStop ?? null,
				delegationError: input.delegationError,
				tediName,
				taskTitle,
			}),
		};
	}
	const verificationMissing =
		input.childStop?.stopReason === VERIFICATION_MISSING_STOP_REASON;
	if (
		input.declaredOutcome === "failed" ||
		input.declaredOutcome === "needs_follow_up" ||
		(input.childStop && !verificationMissing)
	) {
		const failureReason =
			input.declaredOutcome === "needs_follow_up" ||
			input.childStop?.outcome === "partial"
				? "partial_result"
				: input.childStop && !input.childStop.output
					? "stopped_without_output"
					: "delegation_failed";
		const feedOutcome =
			failureReason === "partial_result"
				? "partial"
				: failureReason === "stopped_without_output"
					? "no_output"
					: "failed";
		return {
			...failed,
			releaseReason: "delegation_reported_non_completion",
			failureReason,
			recoveryHints: ["redispatch_same_work_order"],
			feedOutcome,
			body: `${delegationFeedSentence(feedOutcome, tediName, taskTitle)} It stays open so it can be continued or sent again. ${delegationProofTranscriptPreview(input.proof.transcript)?.replace(DECLARED_OUTCOME_LINE, "") || "The child-run trace has the reported reason."}`,
		};
	}
	if (verificationMissing) {
		// A success claim without the requested verification output stays partial.
		return {
			...failed,
			releaseReason: "delegation_verification_missing",
			failureReason: "partial_result",
			recoveryHints: [
				"redispatch_same_work_order",
				"require_durable_proof_ref",
			],
			feedOutcome: "unverified",
			body: `${delegationFeedSentence("unverified", tediName, taskTitle)} Reason: ${input.childStop?.detail ?? "verification output missing"}. Re-run the exact check where the work was done, quote its output under “Verification output:”, then complete it again.`,
		};
	}
	return {
		outcome: "succeeded",
		workItemDisposition: "accepted",
		releaseReason: "delegation_completed",
		failureReason: undefined,
		retryable: false,
		recoveryHints: [],
		feedOutcome: "succeeded",
		body:
			input.answer ??
			delegationCompletionProofBody({
				childRunId: input.childRunId,
				proof: input.proof,
			}),
		blocker,
	};
}
