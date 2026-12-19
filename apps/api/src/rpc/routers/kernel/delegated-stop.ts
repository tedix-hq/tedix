import {
	parseEarlyStopMarker,
	stripSyntheticMarkers,
} from "./delegated-output";
import {
	BLOCKED_STOP_REASON,
	type DelegationBlocker,
	parseDelegationBlocker,
} from "./delegation-blocker";
import {
	hasVerificationOutput,
	VERIFICATION_MISSING_STOP_REASON,
} from "./delegation-verification";

export type DelegatedStopOutcome = "partial" | "failed";

export type DelegatedStopClassification = {
	/** `partial` when the child produced substantive text; `failed` when only markers remained or execution was explicitly refused. */
	outcome: DelegatedStopOutcome;
	/** Structured reason id (`context_ceiling`, `step_ceiling`, `budget_exhausted`, `provider_error`, `reported_partial`, `early_stop`, `blocked`). */
	stopReason: string;
	/** Operator-facing sentence: `Stopped after 17 steps: per-turn cumulative input-token ceiling reached`. */
	detail: string;
	/** Step count parsed from the marker, when the runtime reported one. */
	steps: number | null;
	/** The child's assistant text with synthetic markers stripped and trimmed. */
	output: string;
	/** The structured blocker the child declared (or that its text plainly carries), when it could not proceed. */
	blocker?: DelegationBlocker | null;
};

const REPORTED_PARTIAL_RE =
	/^\s*(?:\*{1,2})?Partial(?:\s+result)?\s*(?::|—|-)/i;
// Existing terminal-refusal vocabulary, restricted to the latest answer's start.
const REPORTED_REFUSAL_RE =
	/^(?:[\s#*>`🔴⛔❌]|⚠\uFE0F?)*(?:(?:Status|Outcome):\s*[*`]*\s*(?:Blocked|(?:403\s+)?Forbidden|Execution\s+(?:blocked|denied))\b|(?:Blocked(?:\s+fail-closed)?|(?:403\s+)?Forbidden)\s*:|Execution\s+(?:blocked|denied)\b)/iu;

const STRUCTURED_STOP_REASONS = new Set([
	"budget_exhausted",
	"step_ceiling",
	"context_ceiling",
	// A definitely non-retryable provider fault sealed by the durable turn
	// (`provider-error-settlement.ts`) rather than re-driven.
	"provider_error",
]);

const STRUCTURED_STOP_LABELS: Record<string, string> = {
	budget_exhausted: "inference token budget exhausted mid-turn",
	step_ceiling: "per-turn provider-call ceiling reached",
	context_ceiling: "per-turn cumulative input-token ceiling reached",
	provider_error: "provider error sealed the turn",
};

/** Whether `value` is a runtime-owned structured stop reason (not model prose). */
export function isStructuredDelegatedStopReason(
	value: string | null | undefined,
): value is string {
	return typeof value === "string" && STRUCTURED_STOP_REASONS.has(value);
}

function stopDetail(input: { reason: string; steps: number | null }): string {
	return input.steps !== null
		? `Stopped after ${input.steps} ${input.steps === 1 ? "step" : "steps"}: ${input.reason}`
		: `Stopped early: ${input.reason}`;
}

/**
 * Classify a terminal child run. Returns `null` when the caller should use its
 * ordinary completed/failed disposition. A marker-only stop is failed; a
 * runtime stop with substantive child text is partial. When both are present,
 * the runtime's structured reason takes precedence over the text marker.
 */
export function classifyDelegatedStop(input: {
	assistantText: string | null | undefined;
	structuredStopReason: string | null | undefined;
	/**
	 * The work order's verify command, when one was requested. A final text
	 * that lacks the `Verification output:` section is then a partial with
	 * `stopReason: "verification_missing"` — the child never proved its claim.
	 */
	verifyCommand?: string | null;
}): DelegatedStopClassification | null {
	const text = input.assistantText ?? "";
	const marker = parseEarlyStopMarker(text);
	const output = stripSyntheticMarkers(text);
	const reportedPartial = REPORTED_PARTIAL_RE.test(output);
	const reportedRefusal = REPORTED_REFUSAL_RE.test(output);
	const structured = isStructuredDelegatedStopReason(input.structuredStopReason)
		? input.structuredStopReason
		: null;
	const verifyCommand = input.verifyCommand?.trim() || null;
	// A declared or plainly carried blocker outranks the stop mechanics: a
	// child that could not start is blocked whether or not it also ran into a
	// ceiling while trying, and its text is a report of the gap, not output.
	const blocker = parseDelegationBlocker(output);
	if (blocker) {
		return {
			outcome: "failed",
			stopReason: BLOCKED_STOP_REASON,
			detail: blocker.detail,
			steps: marker?.steps ?? null,
			output,
			blocker,
		};
	}
	if (!structured && !marker && reportedRefusal) {
		return {
			outcome: "failed",
			stopReason: "reported_refusal",
			detail: "The tedi reported that execution was blocked or denied",
			steps: null,
			output,
		};
	}
	if (!structured && !marker && !reportedPartial) {
		if (!verifyCommand || hasVerificationOutput(output)) return null;
		return {
			outcome: output.length > 0 ? "partial" : "failed",
			stopReason: VERIFICATION_MISSING_STOP_REASON,
			detail: `verification output missing (required: ${verifyCommand})`,
			steps: null,
			output,
		};
	}
	const stopReason = structured ?? marker?.stopReason ?? "reported_partial";
	const detail = marker
		? stopDetail(marker)
		: structured
			? stopDetail({
					reason: STRUCTURED_STOP_LABELS[structured] ?? structured,
					steps: null,
				})
			: "The tedi reported a partial result";
	return {
		outcome: output.length > 0 ? "partial" : "failed",
		stopReason,
		detail,
		steps: marker?.steps ?? null,
		output,
	};
}
