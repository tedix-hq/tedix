import { selectRetainIndex } from "@tedix/context-core/compaction-boundary";
import type { TediSessionMessage } from "@tedix/tedi-session/session-harness";

/** Compact before the hard input limit, leaving room for the response. */
const COMPACTION_TRIGGER_RATIO = 0.85;

/** Share of the history budget targeted for the retained tail. */
export const COMPACTION_TARGET_RATIO = 0.3;

/** Keep at most about 20,000 estimated tokens verbatim after compaction. */
export const MAX_RETAINED_HISTORY_CHARS = 20_000 * 4;

/** Minimum room needed to produce a useful checkpoint beside a retained turn. */
export const MIN_COMPACTED_HISTORY_CHARS = 512;

/** Hard ceiling on the checkpoint body, whatever the summarizer returns. */
export const CHECKPOINT_MAX_CHARS = 1200;

/** Fixed per-message overhead, matching the assembly-side estimator. */
const ROLE_PREFIX_CHARS = 20;

/** Divide the input budget between fixed context and history using the char/4 estimate. */
export function getHistoryTokenLimits(
	maxPromptTokens: number,
	nonHistoryChars: number,
): {
	inputBudgetChars: number;
	historyBudgetChars: number;
	retainTargetChars: number;
} {
	const inputBudgetChars = Math.max(0, maxPromptTokens * 4);
	const historyBudgetChars = Math.max(0, inputBudgetChars - nonHistoryChars);
	return {
		inputBudgetChars,
		historyBudgetChars,
		retainTargetChars: Math.min(
			Math.floor(historyBudgetChars * COMPACTION_TARGET_RATIO),
			MAX_RETAINED_HISTORY_CHARS,
		),
	};
}

export function shouldCompactHistory(
	totalChars: number,
	inputBudgetChars: number,
): boolean {
	return (
		inputBudgetChars > 0 &&
		totalChars >= inputBudgetChars * COMPACTION_TRIGGER_RATIO
	);
}

export function historyReplayChars(
	history: readonly TediSessionMessage[],
): number {
	return history.reduce(
		(sum, message) => sum + message.content.length + ROLE_PREFIX_CHARS,
		0,
	);
}

/**
 * Find the first retained message without cutting through a turn. If the
 * shared selector cannot advance, keep the newest turn rather than leaving
 * the caller to erase history outright.
 */
export function selectKernelRetainIndex(
	history: readonly TediSessionMessage[],
	retainTargetChars: number,
): number | undefined {
	if (history.length < 2) return undefined;

	const weightedHistory = history.map((message) => ({
		role: message.role,
		weight: message.content.length + ROLE_PREFIX_CHARS,
	}));
	const selected = selectRetainIndex(weightedHistory, retainTargetChars);
	const keepFrom =
		selected?.retainFrom ??
		history.findLastIndex((message) => message.role === "user");

	if (keepFrom <= 0 || keepFrom >= history.length) return undefined;
	return keepFrom;
}

/**
 * Use the largest non-ranking request to measure the route prompt. Aggregated
 * step usage also includes rankings and summarization and can overstate pressure.
 */
export function routeAttemptPromptTokens(
	attempts: ReadonlyArray<{
		identity?: { provider?: string } | null;
		usage?: { inputTokens?: number | null } | null;
	}>,
): number | null {
	let best: number | null = null;
	let bestAny: number | null = null;
	for (const attempt of attempts) {
		const tokens = attempt.usage?.inputTokens;
		if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0)
			continue;
		bestAny = bestAny === null ? tokens : Math.max(bestAny, tokens);
		if (attempt.identity?.provider === "typesafe") continue;
		best = best === null ? tokens : Math.max(best, tokens);
	}
	return best ?? bestAny;
}

export type StepPressureAction = "prompt" | "compact" | "remeasure";

export interface StepPressure {
	action: StepPressureAction;
	/** Provider-reported prompt tokens of the last persisted step, or null. */
	measuredPromptTokens: number | null;
	/** Chars the next request is projected to cost. */
	projectedPromptChars: number;
	reason: "unmeasured" | "under_trigger" | "over_trigger";
}

/**
 * Apply the same trigger before each step using the previous persisted step's
 * measured prompt plus everything appended since. The projection can only
 * trigger compaction earlier than the whole-prompt estimate. If usage is
 * missing and the estimate is below the trigger, the caller reloads to remeasure.
 */
export function assessStepPressure(input: {
	/** `payload.usage.inputTokens` of the newest persisted assistant step. */
	measuredPromptTokens: number | null;
	/** Chars appended to the prompt since that step was measured. */
	appendedChars: number;
	/** The turn-start estimator's measurement of the whole prompt, in chars. */
	estimatedTotalChars: number;
	inputBudgetChars: number;
}): StepPressure {
	const measured =
		typeof input.measuredPromptTokens === "number" &&
		Number.isFinite(input.measuredPromptTokens) &&
		input.measuredPromptTokens > 0
			? input.measuredPromptTokens
			: null;
	const projectedPromptChars =
		measured === null
			? input.estimatedTotalChars
			: Math.max(
					input.estimatedTotalChars,
					measured * 4 + Math.max(0, input.appendedChars),
				);
	const over = shouldCompactHistory(
		projectedPromptChars,
		input.inputBudgetChars,
	);
	if (over) {
		return {
			action: "compact",
			measuredPromptTokens: measured,
			projectedPromptChars,
			reason: "over_trigger",
		};
	}
	return {
		action: measured === null ? "remeasure" : "prompt",
		measuredPromptTokens: measured,
		projectedPromptChars,
		reason: measured === null ? "unmeasured" : "under_trigger",
	};
}
