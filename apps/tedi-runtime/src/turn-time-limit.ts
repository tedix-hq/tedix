import type { DelegatedTurnBudget } from "./delegation-budget";

const MINUTE_MS = 60_000;
/** The caller needs a moment to read the settled answer before it gives up. */
const SETTLEMENT_MS = MINUTE_MS;
/** Time kept for one tool-free closing report after the tools stop. */
const CLOSING_REPORT_MS = 2 * MINUTE_MS;
const MAX_NOTICE_MS = 10 * MINUTE_MS;
/** One hung tool call must not use up the whole turn. */
const MAX_TOOL_CALL_MS = 15 * MINUTE_MS;

const TURN_TIME_LIMIT_STOP = "the turn's time limit was reached";

/** Limits of a turn whose caller asked for a longer time than the default. */
export function turnTimeBudget(
	minutes: number,
	startedAt: number,
): DelegatedTurnBudget {
	const until = startedAt + minutes * MINUTE_MS - SETTLEMENT_MS;
	const deadlineAt = until - CLOSING_REPORT_MS;
	const noticeMs = Math.min(MAX_NOTICE_MS, (minutes * MINUTE_MS) / 4);
	return { deadlineAt, closing: { noticeAt: deadlineAt - noticeMs, until } };
}

export function deadlineStopReason(budget: DelegatedTurnBudget): string {
	return budget.closing
		? TURN_TIME_LIMIT_STOP
		: "delegated wall-clock deadline reached";
}

export function isTurnTimeLimitStop(
	reason: string | null | undefined,
): boolean {
	return reason === TURN_TIME_LIMIT_STOP;
}

/** When one tool call must end: the turn's deadline, or sooner in a long turn. */
export function toolCallDeadline(
	budget: DelegatedTurnBudget | undefined,
	now = Date.now(),
): number | undefined {
	return budget?.closing && budget.deadlineAt !== undefined
		? Math.min(budget.deadlineAt, now + MAX_TOOL_CALL_MS)
		: budget?.deadlineAt;
}

/** What the model reads on every step once the end of a long turn is near. */
export function turnTimeNotice(
	budget: DelegatedTurnBudget | undefined,
	now = Date.now(),
): string | null {
	if (!budget?.closing || budget.deadlineAt === undefined) return null;
	if (now < budget.closing.noticeAt || now >= budget.deadlineAt) return null;
	const minutes = Math.max(
		1,
		Math.floor((budget.deadlineAt - now) / MINUTE_MS),
	);
	return (
		`[Runtime notice] About ${minutes} minute${minutes === 1 ? "" : "s"} left in this turn. ` +
		"Start no long command and no new part of the task. Commit the work that is ready, " +
		"then write the final report your task asks for: what is done, what is committed and what remains. " +
		"Your tools stop when the time is up."
	);
}

/** The tool-free closing request once the time is up. */
export const TURN_TIME_LIMIT_REPORT =
	"The time for this turn is up and your tools have stopped. Do not call tools. " +
	"Write the final report your task asks for, using only what you already did and saw: " +
	"what is done, what is committed, what remains and the next step. " +
	"If the task asks for a closing result line, end with exactly one, and report the work as incomplete " +
	"unless every part of it is really done.";
