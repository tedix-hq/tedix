import { and, gt, inArray, lte } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { listRunnerPolicyOrgs } from "../runner-policy";
import { openProductionVerificationPass } from "./production-verification-pass";

/**
 * The hourly part of production verification: finish Work still waiting on
 * checks that policy no longer asks for, then open an hourly pass for each
 * organization that completed Work in the last hour.
 */
export async function runHourlyProductionVerification(
	db: DbQueryClient,
	now: string,
) {
	const events = coreTable(db, d1WorkEvents);
	// Organizations that completed or handed in Work in the last hour
	// (idx_work_events_occurred), plus those with a runner policy, which is
	// where Work handed in before this change still waits on checks.
	const recent = await db
		.selectDistinct({ orgId: events.orgId })
		.from(events)
		.where(
			and(
				gt(
					events.occurredAt,
					new Date(Date.parse(now) - 3_600_000).toISOString(),
				),
				lte(events.occurredAt, now),
				inArray(events.eventType, ["work.completed", "work.handed_in"]),
			),
		)
		.limit(100);
	const orgIds = new Set(recent.map((row) => row.orgId));
	if (coreStore(db) === "postgres")
		for (const orgId of await listRunnerPolicyOrgs(db)) orgIds.add(orgId);
	let passes = 0;
	for (const orgId of orgIds) {
		try {
			// Also completes Work still waiting on checks policy no longer asks for.
			if (
				await openProductionVerificationPass(db, {
					orgId,
					now,
					cadence: "hourly",
				})
			)
				passes++;
		} catch (error) {
			console.warn("[production-verification] hourly pass failed", {
				orgId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { verificationPasses: passes };
}
