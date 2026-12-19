import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import type { LocalExecutor } from "@tedix/api-contract/schemas/runner-routing";

/** One reported limit or balance, in the tool's own words. */
export interface UsageWindow {
	/** Plain name, e.g. "Weekly", "5-hour", "Credits". */
	name: string;
	/** Share of the limit used, 0-100. */
	usedPercent?: number;
	/** Share left, 0-100, when the tool reports remaining instead. */
	remainingPercent?: number;
	/** When the window resets, epoch ms. */
	resetAt?: number;
	/** Provider-reported window length, when available. */
	durationMinutes?: number;
	/** Extra plain detail, e.g. "79.85 left" or "9 of 10 sessions". */
	detail?: string;
}
export interface BudgetSnapshot {
	observedAt: number;
	source: "native" | "error" | "unknown";
	readingSource?: RunnerPlanUsage["source"];
	nativePlanUsage?: RunnerPlanUsage;
	remainingPercent?: number;
	/** True for measured window totals, false for a status-only aggregate. */
	remainingFromWindows?: boolean;
	/** Reset of a status reading; null means it has no reset of its own. */
	remainingResetAt?: number | null;
	resetAt?: number;
	estimatedCostUsd?: number;
	credits?: { balance: number; total?: number; observedAt: number };
	backoffUntil?: number;
	backoffStartedAt?: number;
	backoffKind?: "preparation" | "auth";
	providerBackoffs?: Record<string, BudgetSnapshot>;
	consecutiveLimits?: number;
	/** The plan or credit source the tool reported, e.g. "pro" or "azure". */
	plan?: string;
	/** Each limit the tool itself reports, with its reset time. */
	windows?: UsageWindow[];
	previousUsage?: UsageSample;
	usageAnchor?: UsageSample;
	subscriptionUse?: WeeklySubscriptionUse;
	/** Plain words on what the tool does or does not expose. */
	note?: string;
}
export type ExecutorBudgets = Partial<Record<LocalExecutor, BudgetSnapshot>>;

export interface WeeklySubscriptionUse {
	asOf: number;
	interactivePercent: number;
	runnerPercent: number;
}

type UsageSample = Pick<
	BudgetSnapshot,
	| "observedAt"
	| "source"
	| "windows"
	| "remainingPercent"
	| "remainingFromWindows"
	| "resetAt"
	| "plan"
>;

export interface AttemptQuotaSample {
	window?: string;
	resetAt?: number;
	percent: number;
}
