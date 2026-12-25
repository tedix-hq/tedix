import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import type { UsageLimits } from "@tedix/api-contract/schemas/billing-usage-limits";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { planLimitRows } from "@tedix/api-contract/utils/plan-limit-rows";
import type { CreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import type { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";

/** The newest reading of each plan, from runner reports and the credit pool. */
export function latestPlanReadings(
	reports: Awaited<ReturnType<typeof listDispatcherHealthReports>>,
	pool: CreditPoolSnapshot | null,
	now: number,
): Record<string, RunnerPlanUsage> {
	const limits = new Map<string, RunnerPlanUsage>();
	const addReading = (key: string, reading: RunnerPlanUsage) => {
		const latest = limits.get(key);
		if (
			reading.observedAt <= now &&
			(!latest || reading.observedAt > latest.observedAt)
		)
			limits.set(key, reading);
	};
	for (const report of reports) {
		for (const [provider, reading] of Object.entries(
			report.duty?.planUsage ?? {},
		)) {
			addReading(provider, reading);
		}
		for (const provider of report.duty?.providers ?? []) {
			if (provider.planUsage)
				addReading(`host:${report.reporterId}:${provider.id}`, {
					...provider.planUsage,
					label: provider.name,
				});
		}
	}
	if (pool) {
		const allowance = monthlyAllowanceCredits(pool);
		const durationMinutes =
			(Date.parse(pool.periodEnd) - Date.parse(pool.periodStart)) / 60_000;
		limits.set("tedix-credits", {
			source: "billing",
			observedAt: now,
			windows: [
				{
					name: "Monthly allowance",
					usedPercent:
						allowance > 0
							? Math.min(100, (pool.usedCredits * 100) / allowance)
							: undefined,
					resetAt: Date.parse(pool.periodEnd),
					durationMinutes:
						durationMinutes > 0 ? Math.round(durationMinutes) : undefined,
				},
			],
		});
	}
	return Object.fromEntries(limits);
}

/** A runner reports times as numbers; one no date can hold has no time. */
function isoTime(at: number | undefined): string | null {
	if (at === undefined) return null;
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The readings as the rows Usage > Limits shows, with times agents can read. */
export function usageLimitPlans(
	limits: Record<string, RunnerPlanUsage>,
): UsageLimits["plans"] {
	return planLimitRows(limits).map(({ name, reading }) => ({
		name,
		plan: reading?.plan ?? null,
		observedAt: isoTime(reading?.observedAt),
		windows: (reading?.windows ?? []).map((window) => ({
			name: window.name,
			usedPercent: window.usedPercent ?? null,
			resetAt: isoTime(window.resetAt),
		})),
		creditsRemaining: reading?.credits?.balance ?? null,
	}));
}
