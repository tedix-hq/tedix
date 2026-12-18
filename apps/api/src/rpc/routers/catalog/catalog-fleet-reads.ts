import { countAutoSyncBaseApps } from "@tedix/db/queries/apps";
import { getCatalogHealthSummary } from "@tedix/db/queries/catalog/catalog-health-summary";
import {
	getCatalogStats,
	getCatalogSyncStatus,
} from "@tedix/db/queries/catalog/categories-stats";
import { getRecentAppCatalogSyncLogs } from "@tedix/db/queries/catalog/sync-logs";
import { skipOutputValidation } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { syncLogSourceLabel } from "./catalog-quality";
import { fleetCatalogOs } from "./policy-quality";

/**
 * Get catalog statistics
 * GET /catalog/stats
 */
export const getStatsCatalog = fleetCatalogOs.getStats
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => {
		const { db } = context;

		// Get stats and sync status
		const [stats, syncStatus, autoSyncEnabledBaseApps] = await Promise.all([
			getCatalogStats(db, false),
			getCatalogSyncStatus(db),
			countAutoSyncBaseApps(db),
		]);
		return {
			total: stats.total,
			mcp: stats.mcp,
			withInteractive: stats.withInteractive,
			withWrites: stats.withWrites,
			sourceBreakdown: stats.sourceBreakdown,
			lastSyncedAt: syncStatus.lastSyncedAt,
			syncSource: syncStatus.syncSource,
			autoSyncEnabledBaseApps,
		};
	});

/**
 * Get health status summary
 * GET /catalog/health-summary
 */
export const getHealthSummaryCatalog = fleetCatalogOs.getHealthSummary
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => {
		return getCatalogHealthSummary(context.db);
	});

/**
 * Get recent sync logs for pipeline monitoring
 * GET /catalog/sync-logs
 */
export const getSyncLogsCatalog = fleetCatalogOs.getSyncLogs
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const limit = input.limit ?? 20;
		const [logs, syncStatus] = await Promise.all([
			getRecentAppCatalogSyncLogs(db, limit),
			getCatalogSyncStatus(db),
		]);
		const latestLogStartedAt = logs[0]?.startedAt
			? Date.parse(logs[0].startedAt)
			: 0;
		const latestAppSyncedAt = syncStatus.lastSyncedAt
			? Date.parse(syncStatus.lastSyncedAt)
			: 0;
		const freshnessLog =
			syncStatus.lastSyncedAt && latestAppSyncedAt > latestLogStartedAt
				? [
						{
							id: `latest-app-sync-${syncStatus.lastSyncedAt}`,
							syncType: "app_update",
							source: syncStatus.syncSource ?? "app_catalog",
							startedAt: syncStatus.lastSyncedAt,
							completedAt: syncStatus.lastSyncedAt,
							appsDiscovered: syncStatus.appsCount,
							appsUpdated: null,
							appsRemoved: null,
							appsFailed: null,
							status: "completed",
							error: null,
						},
					]
				: [];
		return {
			logs: [
				...freshnessLog,
				...logs.map((log) => ({
					id: log.id,
					syncType: log.syncType,
					source: syncLogSourceLabel(log.source, log.details),
					startedAt: log.startedAt,
					completedAt: log.completedAt ?? null,
					appsDiscovered: log.appsDiscovered ?? null,
					appsUpdated: log.appsUpdated ?? null,
					appsRemoved: log.appsRemoved ?? null,
					appsFailed: log.appsFailed ?? null,
					status: log.status ?? null,
					error: log.error ?? null,
				})),
			].slice(0, limit),
		};
	});

export const getStatsRoute = skipOutputValidation(getStatsCatalog);

export const getHealthSummaryRoute = skipOutputValidation(
	getHealthSummaryCatalog,
);

export const getSyncLogsRoute = skipOutputValidation(getSyncLogsCatalog);
