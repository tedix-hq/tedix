import { JevMissingRateError } from "./jev-judgment-errors";

export function feedbackKey(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/**
 * The MCP tool call dies at 15 s. Each step gets its own budget and the whole
 * call a deadline, all below that, so a slow step is named instead of the call
 * hanging until the transport gives up.
 */
export const SESSION_FEEDBACK_BUDGET_MS = {
	loadLessons: 3_000,
	compareRules: 4_000,
	total: 9_000,
} as const;

export type SessionFeedbackStep =
	| "load_lessons"
	| "compare_rules"
	| "write_lessons";

export class SessionFeedbackStepTimeoutError extends Error {
	constructor(
		readonly step: SessionFeedbackStep,
		readonly budgetMs: number,
	) {
		super(`Session feedback step ${step} exceeded its ${budgetMs} ms budget`);
		this.name = "SessionFeedbackStepTimeoutError";
	}
}

export function comparisonFailure(cause: unknown): string {
	if (typeof cause === "string") return cause;
	return cause instanceof SessionFeedbackStepTimeoutError
		? "step_timeout"
		: cause instanceof JevMissingRateError
			? "missing_rate"
			: cause instanceof SyntaxError
				? "unparseable_result"
				: `error:${cause instanceof Error ? cause.name : typeof cause}`;
}

export function withBudget<T>(
	step: SessionFeedbackStep,
	budgetMs: number,
	work: Promise<T>,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new SessionFeedbackStepTimeoutError(step, budgetMs)),
			Math.max(0, budgetMs),
		);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
