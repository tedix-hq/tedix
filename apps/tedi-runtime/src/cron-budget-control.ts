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
	return { resetAtMs: nowMs + BUDGET_PAUSE_MS, reason };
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

interface PauseStorage {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
}

/** Denials that refuse every turn of this tedi until the month renews. */
const MONTHLY_LIMIT_CODES: ReadonlySet<string> = new Set([
	"monthly_credit_limit_reached",
	"tedi_monthly_credit_cap_reached",
]);

/**
 * Pause this tedi's turns no person started after any turn, a person's
 * included, met the organization's or the tedi's monthly credit limit. A
 * member's own cap or a Work budget does not pause other turns.
 */
export async function recordMonthlyLimitPause(
	storage: PauseStorage,
	error: unknown,
	nowMs: number,
): Promise<void> {
	const denied = billingPolicyDeniedWorkflowResult(error);
	if (!denied || !MONTHLY_LIMIT_CODES.has(denied.billingCode)) return;
	const current = await storage.get<CronBudgetSuppression>(
		CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
	);
	// An active pause keeps its expiry so the next turn re-checks on time.
	if (current && shouldSuppressCronForBudget(current, nowMs)) return;
	await storage.put(
		CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
		buildCronBudgetSuppression(denied.error, nowMs),
	);
}

/** The active pause, or null; unreadable storage never pauses a turn. */
export async function activeBudgetPause(
	storage: Pick<PauseStorage, "get">,
	nowMs: number,
): Promise<CronBudgetSuppression | null> {
	const stored = await storage
		.get<CronBudgetSuppression>(CRON_BUDGET_SUPPRESSION_STORAGE_KEY)
		.catch(() => undefined);
	return stored && shouldSuppressCronForBudget(stored, nowMs) ? stored : null;
}
