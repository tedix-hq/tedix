import type { DbClient } from "@tedix/db/client";
import { mineAuditDecisions } from "./home-reflection-audit-decisions";
import type { HomeReflectionBudget } from "./home-reflection-facts";
import { minePlanDecisions } from "./home-reflection-plan-decisions";

/** Lookback window for both event sources. Matches the reflection cron cadence. */
const LOOKBACK_HOURS = 9;

export interface HomeReflectionResult extends HomeReflectionBudget {
	eventsScanned: number;
}

/**
 * Mine explicit operator decisions from the Home conversation audit log and
 * plan-decision events from kernel_runtime_events into organization memory.
 * Audit decisions go first; both sources share one write budget.
 *
 * Called from MemoryReflectionWorkflow step "mine-home-decisions".
 */
export async function mineHomeOperatorDecisions(
	db: DbClient,
	{
		orgId,
	}: {
		orgId: string;
	},
): Promise<HomeReflectionResult> {
	const since = new Date(Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000);

	const budget: HomeReflectionBudget = {
		factsWritten: 0,
		factsSkipped: 0,
		budgetHit: false,
	};
	const auditEventsScanned = await mineAuditDecisions(
		db,
		{ orgId, since },
		budget,
	);
	const planEventsScanned = await minePlanDecisions(
		db,
		{ orgId, since },
		budget,
	);

	return { eventsScanned: auditEventsScanned + planEventsScanned, ...budget };
}
