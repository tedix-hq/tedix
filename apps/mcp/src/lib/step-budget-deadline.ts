import { createMcpLogger } from "../log";

const log = createMcpLogger("mcp.step_budget");

export const TIMED_OUT = Symbol("timed out");

/** Limit the caller's wait without cancelling the pending operation. */
export async function waitWithin<T>(
	pending: Promise<T>,
	ms: number,
	start: "now" | "after_yield" = "now",
): Promise<T | typeof TIMED_OUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
		const arm = () => {
			timer = setTimeout(() => resolve(TIMED_OUT), ms);
		};
		if (start === "after_yield") timer = setTimeout(arm, 0);
		else arm();
	});
	try {
		return await Promise.race([pending, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

export class StepBudgetExceededError extends Error {
	readonly code = "STEP_BUDGET_EXCEEDED";
	readonly step: string;
	readonly budgetMs: number;

	constructor(step: string, budgetMs: number) {
		super(`${step} exceeded its ${budgetMs}ms budget`);
		this.name = "StepBudgetExceededError";
		this.step = step;
		this.budgetMs = budgetMs;
	}
}

/**
 * Which part of a step used its budget. `isolate_busy` means the timer ran
 * late because the isolate was running other code, so the awaited store may
 * not have been slow. `blockedMs` is how long other code ran before a cache
 * read started; `lateMs` is how late the budget timer ran.
 */
export type StepBudgetPhase = {
	phase: string;
	queuedMs?: number;
	blockedMs?: number;
	lateMs?: number;
};

/**
 * A streamed step that is still receiving data is slow, not wedged. While it
 * reports progress within the last budget window it keeps running, up to
 * `maxMs` from its start; a stall of one full budget still trips it.
 */
export type StepBudgetProgress = {
	/** `Date.now()` when the step last made progress, if it has started. */
	lastProgressAt: () => number | undefined;
	maxMs: number;
};

/** A budget timer this late was held up by other code in the isolate. */
const LATE_TIMER_MS = 100;

/** The single structured diagnosis line for a wedged step. */
export function reportStepBudgetExceeded(
	step: string,
	budgetMs: number,
	resource?: string,
	timeoutLevel: "info" | "warn" | "error" = "error",
	detail?: StepBudgetPhase,
): void {
	log[timeoutLevel]("Step budget exceeded", {
		event: "step_budget.exceeded",
		step,
		budgetMs,
		phase: detail?.phase,
		queuedMs: detail?.queuedMs,
		blockedMs: detail?.blockedMs,
		lateMs: detail?.lateMs,
		resourceKey: resource,
		outcome: "unavailable",
		error: new StepBudgetExceededError(step, budgetMs),
	});
}

/**
 * Await `promise`, but never longer than `budgetMs`. On the budget tripping,
 * emit the structured diagnosis line and reject with
 * {@link StepBudgetExceededError}. The underlying promise keeps running; its
 * eventual settlement never surfaces as an unhandled rejection. A strict
 * deadline skips the extra event-loop turn for a late timer and discards results
 * observed at or after the deadline.
 */
export function withStepBudget<T>(
	step: string,
	budgetMs: number,
	promise: Promise<T>,
	resource?: string,
	timeoutLevel?: "info" | "warn" | "error",
	detail?: StepBudgetPhase,
	policy?: StepBudgetProgress | "strict",
): Promise<T> {
	const strict = policy === "strict";
	const progress = strict ? undefined : policy;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const armedAt = Date.now();
	let dueAt = armedAt + budgetMs;
	const deadline = new Promise<never>((_, reject) => {
		let late = false;
		const expire = () => {
			const now = Date.now();
			const lateMs = now - dueAt;
			// Let I/O that finished while other code held the isolate settle
			// before calling the step slow.
			const isolateBusy = late || lateMs >= LATE_TIMER_MS;
			if (!strict && !late && isolateBusy) {
				late = true;
				timer = setTimeout(expire, 0);
				return;
			}
			const lastProgressAt = progress?.lastProgressAt();
			if (progress && lastProgressAt !== undefined) {
				const nextDueAt = Math.min(
					lastProgressAt + budgetMs,
					armedAt + progress.maxMs,
				);
				if (nextDueAt > now) {
					dueAt = nextDueAt;
					late = false;
					timer = setTimeout(expire, nextDueAt - now);
					return;
				}
			}
			reportStepBudgetExceeded(
				step,
				budgetMs,
				resource,
				timeoutLevel,
				isolateBusy ? { ...detail, phase: "isolate_busy", lateMs } : detail,
			);
			reject(new StepBudgetExceededError(step, budgetMs));
		};
		timer = setTimeout(expire, budgetMs);
	});
	const result = strict
		? promise.finally(() => {
				if (Date.now() >= dueAt) return deadline;
			})
		: promise;
	return Promise.race([result, deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}
