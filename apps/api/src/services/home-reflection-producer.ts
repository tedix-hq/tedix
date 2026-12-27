import type { DbClient } from "@tedix/db/client";
import { mineAuditDecisions } from "./home-reflection-audit-decisions";
import type { HomeReflectionBudget } from "./home-reflection-facts";

/** Lookback window for operator audit events. Matches the reflection cron cadence. */
const LOOKBACK_HOURS = 9;

export interface HomeReflectionResult extends HomeReflectionBudget {
	eventsScanned: number;
}

/**
 * Mine operator decisions and explicitly durable approval reasons from the
 * Home conversation audit log into organization memory.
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
	const eventsScanned = await mineAuditDecisions(db, { orgId, since }, budget);
	return { eventsScanned, ...budget };
}
