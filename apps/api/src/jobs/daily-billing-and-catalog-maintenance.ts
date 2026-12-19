/// <reference path="../../worker-configuration.d.ts" />
/**
 * 2am UTC cost rollups + catalog sync log maintenance.
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";

export async function runDailyBillingAndCatalogMaintenance(
	env: CloudflareEnv,
	runId: string,
): Promise<Record<string, number>> {
	console.log(`[Scheduled] Running billing/catalog maintenance (${runId})`);
	const { coreDb } = await import("@tedix/db/core-store/scope");
	const db = coreDb(env);

	const costRollups = await rebuildClosedCostRollups(db);

	let staleSyncsFailed = 0;
	try {
		console.log(`[Scheduled] Starting catalog sync log maintenance (${runId})`);
		const { failStaleAppCatalogSyncLogs } =
			await import("@tedix/db/queries/catalog/sync-logs");
		const syncStartedAt = new Date();
		staleSyncsFailed = await failStaleAppCatalogSyncLogs(
			db,
			new Date(syncStartedAt.getTime() - 6 * 60 * 60 * 1000).toISOString(),
			syncStartedAt.toISOString(),
		);
		if (staleSyncsFailed > 0) {
			console.warn(
				`[Scheduled] Reconciled ${staleSyncsFailed} stale catalog sync log(s)`,
			);
		}
	} catch (syncError) {
		console.warn({
			component: "api.daily-maintenance",
			event: "catalog_sync_log_maintenance_failed",
			runId,
			exception: safeExceptionTopology(syncError),
		});
	}
	const { checkCatalogBrowseTotals } =
		await import("@tedix/db/queries/catalog/categories-stats");
	const catalogTotals = await checkCatalogBrowseTotals(db);
	if (!catalogTotals.matches) {
		throw new Error(
			`Catalog browse totals drift: ${JSON.stringify(catalogTotals)}`,
		);
	}
	return {
		catalogTotalsChecked: 1,
		costRollupDaysBuilt: costRollups.built,
		costRollupDaysFailed: costRollups.failed,
		staleSyncsFailed,
	};
}

/** Organization-days rebuilt per run; usage reads raw rows for the rest. */
const COST_ROLLUP_DAYS_PER_RUN = 200;

/**
 * Build daily cost rollups for closed UTC days that have raw calls but no
 * fresh rollup. Bounded and non-fatal: a failed day stays on raw reads and is
 * retried on the next run. Today is never rolled up.
 */
export async function rebuildClosedCostRollups(
	db: import("@tedix/db/client").DbClient,
	now = new Date(),
): Promise<{ built: number; failed: number }> {
	let built = 0;
	let failed = 0;
	try {
		const { listCostRollupDaysToBuild, rebuildCostRollupDay } =
			await import("@tedix/db/queries/billing/cost-rollups");
		const days = await listCostRollupDaysToBuild(db, COST_ROLLUP_DAYS_PER_RUN, {
			now,
		});
		for (const { organizationId, day } of days) {
			try {
				await rebuildCostRollupDay(db, organizationId, day, { now });
				built++;
			} catch (dayError) {
				failed++;
				console.warn({
					component: "api.daily-maintenance",
					event: "cost_rollup_day_failed",
					organizationId,
					day,
					exception: safeExceptionTopology(dayError),
				});
			}
		}
		console.log(
			`[Scheduled] Cost rollups: built=${built} failed=${failed} selected=${days.length}`,
		);
	} catch (rollupError) {
		console.warn({
			component: "api.daily-maintenance",
			event: "cost_rollup_selection_failed",
			exception: safeExceptionTopology(rollupError),
		});
	}
	return { built, failed };
}
