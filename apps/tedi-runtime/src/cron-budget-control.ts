import {
	billingPolicyDeniedWorkflowResult,
	isBillingPolicyDeniedWorkflowResult,
} from "./billing-reservation-client";

export const CRON_BUDGET_SUPPRESSION_STORAGE_KEY =
	"governance:cron-budget-suppression";

/**
 * How long a billing-policy denial pauses this tedi's scheduled and
 * runtime-started turns. A top-up therefore resumes them within the hour,
 * while a tedi whose credits stay used up logs one refused turn per hour
 * instead of one per wake.
 */
export const BUDGET_PAUSE_MS = 60 * 60 * 1000;

/**
 * How long an inactive subscription pauses them. It outlasts an hourly
 * schedule, so an inactive organization's tedis refuse one turn a day
 * instead of one each hour. A person's completed Workflow turn lifts it.
 */
export const INACTIVE_ENTITLEMENT_PAUSE_MS = 24 * 60 * 60 * 1000;

const INACTIVE_ENTITLEMENT = "entitlement_inactive";

/**
 * A durable pause on turns no person started, after a billing-policy denial
 * (credits used up, inactive subscription, ...). Provider admission against
 * the monthly credit pool stays the real gate.
 */
export interface CronBudgetSuppression {
	resetAtMs: number;
	reason: string;
}

/** The reason a finished cron turn should pause later fires, or null. */
export function cronSuppressionReason(result: unknown): string | null {
	return isBillingPolicyDeniedWorkflowResult(result) ? result.error : null;
}

export function buildCronBudgetSuppression(
	reason: string,
	nowMs: number,
): CronBudgetSuppression {
	const pauseMs =
		pauseCode(reason) === INACTIVE_ENTITLEMENT
			? INACTIVE_ENTITLEMENT_PAUSE_MS
			: BUDGET_PAUSE_MS;
	return { resetAtMs: nowMs + pauseMs, reason };
}

export function shouldSuppressCronForBudget(
	suppression: CronBudgetSuppression,
	nowMs: number,
): boolean {
	return (
		typeof suppression.resetAtMs === "number" &&
		typeof suppression.reason === "string" &&
		nowMs < suppression.resetAtMs
	);
}

/** The synchronous KV of the tedi's Durable Object (`ctx.storage.kv`). */
interface PauseKv {
	get<T>(key: string): T | undefined;
	put(key: string, value: unknown): void;
	delete(key: string): boolean;
}

/** Denials that refuse every turn of this tedi until the month renews. */
const MONTHLY_LIMIT_CODES: ReadonlySet<string> = new Set([
	"monthly_credit_limit_reached",
	"tedi_monthly_credit_cap_reached",
]);

function pauseCode(reason: string): string | undefined {
	return /billing policy: ([a-z_]+)/.exec(reason)?.[1];
}

/**
 * Pause this tedi's turns no person started after any turn, a person's
 * included, met the organization's or the tedi's monthly credit limit, or
 * found the organization's subscription inactive. A member's own cap or a
 * Work budget does not pause other turns. Synchronous, so a wake that
 * overlaps this one already sees the pause.
 */
export function recordBudgetPause(
	kv: PauseKv,
	error: unknown,
	nowMs: number,
): void {
	const denied = billingPolicyDeniedWorkflowResult(error);
	if (
		!denied ||
		!(
			MONTHLY_LIMIT_CODES.has(denied.billingCode) ||
			denied.billingCode === INACTIVE_ENTITLEMENT
		)
	)
		return;
	// An active pause keeps its expiry so the next turn re-checks on time.
	if (activeBudgetPause(kv, nowMs)) return;
	try {
		kv.put(
			CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
			buildCronBudgetSuppression(denied.error, nowMs),
		);
	} catch {
		// Without the pause the next wake asks the credit check again.
	}
}

/** The active pause, or null; unreadable storage never pauses a turn. */
export function activeBudgetPause(
	kv: Pick<PauseKv, "get">,
	nowMs: number,
): CronBudgetSuppression | null {
	let stored: CronBudgetSuppression | undefined;
	try {
		stored = kv.get<CronBudgetSuppression>(CRON_BUDGET_SUPPRESSION_STORAGE_KEY);
	} catch {
		return null;
	}
	return stored && shouldSuppressCronForBudget(stored, nowMs) ? stored : null;
}

/**
 * Whether a pause came from a monthly credit limit, which the turn credit
 * check can confirm lifted: a usage reset, top-up, pay-as-you-go or a new
 * period restores credits before the pause would expire. Other denials keep
 * their pause until it lapses.
 */
export function isMonthlyLimitPause(pause: CronBudgetSuppression): boolean {
	const code = pauseCode(pause.reason);
	return code !== undefined && MONTHLY_LIMIT_CODES.has(code);
}

/**
 * Lift an inactive-subscription pause after a person's Workflow turn
 * completed, which the subscription had to admit. The turn credit check cannot confirm it.
 */
export function liftInactiveEntitlementPause(kv: PauseKv, nowMs: number): void {
	const pause = activeBudgetPause(kv, nowMs);
	if (!pause || pauseCode(pause.reason) !== INACTIVE_ENTITLEMENT) return;
	try {
		kv.delete(CRON_BUDGET_SUPPRESSION_STORAGE_KEY);
	} catch {
		// The pause still lapses on its own.
	}
}

const BUDGET_STOP_LOGGED_STORAGE_KEY = "governance:budget-stop-logged-at";

/**
 * Claim this tedi's one `tedi.facet.budget_stopped` line per hour for turns
 * no person started. Check and write run with no await between them, so of
 * overlapping refused wakes exactly one claims it; the rest log
 * `tedi.facet.budget_paused`.
 */
export function claimBudgetStopLog(kv: PauseKv, nowMs: number): boolean {
	try {
		const last = kv.get<number>(BUDGET_STOP_LOGGED_STORAGE_KEY);
		if (typeof last === "number" && nowMs - last < BUDGET_PAUSE_MS)
			return false;
		kv.put(BUDGET_STOP_LOGGED_STORAGE_KEY, nowMs);
		return true;
	} catch {
		return false;
	}
}
