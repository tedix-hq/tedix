import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { getCatalogSnapshotStats } from "@tedix/db/queries/catalog/scheduled-maintenance";
import {
	startCatalogSnapshotSyncLog,
	updateAppCatalogSyncLog,
} from "@tedix/db/queries/catalog/sync-logs";
import type { Source } from "@tedix/db/schema/catalog";
import {
	catalogSourceForR2Path,
	loadCatalogMaintenancePolicy,
} from "../lib/catalog-sync-source";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { refreshInstalledMcpSchemas } from "./catalog-sync-mcp-refresh";
import type { reconcileSearch } from "./catalog-sync-search";
import type {
	CatalogSyncProgress,
	CatalogSyncWorkflowParams,
} from "./catalog-sync-types";

type CatalogStats = Awaited<ReturnType<typeof getCatalogSnapshotStats>>;

export async function resolveCatalogRegistrySource(
	db: DbClient,
	step: WorkflowStep,
	syncLogId: string,
	r2Path: string,
) {
	return step.do(
		"resolve-registry-source",
		{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
		async () => {
			const policy = await loadCatalogMaintenancePolicy(db);
			const source = catalogSourceForR2Path(r2Path, policy)?.source;
			if (source) await updateAppCatalogSyncLog(db, syncLogId, { source });
			return source ?? null;
		},
	);
}

export async function captureCatalogBeforeStats(
	db: DbClient,
	step: WorkflowStep,
	{ source: liveSource, syncLogId }: CatalogSyncWorkflowParams,
) {
	return step.do(
		"capture-before-stats",
		{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
		async () => {
			// A same-id retry can start after the first dispatch failed.
			if (liveSource === "snapshot")
				await startCatalogSnapshotSyncLog(db, syncLogId);
			return getCatalogSnapshotStats(db);
		},
	);
}

export async function updateCatalogSyncProgress(
	db: DbClient,
	step: WorkflowStep,
	syncLogId: string,
	registrySource: Source | null,
	{ totalAppsDiscovered, sourcesProcessed }: CatalogSyncProgress,
) {
	const sourceSummary =
		sourcesProcessed.length === 1 ? sourcesProcessed[0] : registrySource;
	await step.do(
		"update-sync-log-progress",
		{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
		async () => {
			await updateAppCatalogSyncLog(db, syncLogId, {
				appsDiscovered: totalAppsDiscovered,
				source: sourceSummary,
			});
		},
	);
}

export async function computeCatalogChangelog(
	db: DbClient,
	step: WorkflowStep,
	beforeStats: CatalogStats,
	{ totalInserted, totalUpdated, totalFailed }: CatalogSyncProgress,
	{ totalAppsDisabled, totalListingsRemoved }: RemovalCounts,
) {
	return step.do(
		"compute-changelog",
		{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
		async () => {
			const after = await getCatalogSnapshotStats(db);

			return {
				before: beforeStats,
				after,
				netNewApps: after.total - beforeStats.total,
				netNewMcp: after.mcpCount - beforeStats.mcpCount,
				netNewEnabled: after.enabledCount - beforeStats.enabledCount,
				inserted: totalInserted,
				updated: totalUpdated,
				removed: totalAppsDisabled,
				listingsRemoved: totalListingsRemoved,
				failed: totalFailed,
				syncedAt: new Date().toISOString(),
			};
		},
	);
}

interface RemovalCounts {
	totalAppsDisabled: number;
	totalListingsRemoved: number;
}

export async function finalizeCatalogSync(
	db: DbClient,
	step: WorkflowStep,
	payload: CatalogSyncWorkflowParams,
	progress: CatalogSyncProgress,
	{
		removals: { totalAppsDisabled, totalListingsRemoved },
		changelog,
		search,
		mcpSchemaRefresh,
		success,
	}: {
		removals: RemovalCounts;
		changelog: Awaited<ReturnType<typeof computeCatalogChangelog>>;
		search: Awaited<ReturnType<typeof reconcileSearch>>;
		mcpSchemaRefresh: Awaited<
			ReturnType<typeof refreshInstalledMcpSchemas>
		> | null;
		success: boolean;
	},
) {
	const {
		source: liveSource,
		searchOnly = false,
		syncType,
		syncLogId,
	} = payload;
	const {
		totalInserted,
		totalUpdated,
		totalFailed,
		sourcesProcessed,
		filesProcessed,
		allErrors,
	} = progress;
	await step.do(
		"finalize-sync-log",
		{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
		async () => {
			await updateAppCatalogSyncLog(db, syncLogId, {
				status: success ? "completed" : "failed",
				error: success
					? null
					: "AI Search refresh incomplete; retry searchOnly sync",
				completedAt: new Date().toISOString(),
				appsUpdated: totalInserted + totalUpdated,
				appsRemoved: totalAppsDisabled,
				appsFailed: totalFailed,
				details: {
					...(liveSource === "snapshot"
						? {
								source: payload.snapshotFeed ?? "snapshot",
								upstreamUrl: payload.snapshotUpstreamUrl ?? "",
								snapshotOwner: payload.snapshotOwner ?? "",
								inputHash: payload.snapshotInputHash ?? "",
								snapshotKey: payload.snapshotKey ?? "",
							}
						: {}),
					syncType,
					searchOnly,
					filesProcessed,
					sources: sourcesProcessed,
					changelog: {
						before: changelog.before,
						after: changelog.after,
						netNewApps: changelog.netNewApps,
						netNewMcp: changelog.netNewMcp,
						netNewEnabled: changelog.netNewEnabled,
					},
					inserted: totalInserted,
					updated: totalUpdated,
					listingsRemoved: totalListingsRemoved,
					appsDisabled: totalAppsDisabled,
					vector: search,
					...(mcpSchemaRefresh ? { mcpSchemaRefresh } : {}),
					errors: allErrors.slice(0, 10),
				},
			});
			return { success: true };
		},
	);
}

export async function failCatalogSync(
	db: DbClient,
	syncLogId: string,
	error: string,
	logError = error,
) {
	await updateAppCatalogSyncLog(db, syncLogId, {
		status: "failed",
		completedAt: new Date().toISOString(),
		error: logError,
	});
	return { success: false, error, syncLogId };
}

export async function recordUnexpectedCatalogSyncError(
	db: DbClient,
	syncLogId: string,
	progress: CatalogSyncProgress,
	error: unknown,
) {
	const { totalInserted, totalUpdated, totalFailed } = progress;
	// Ensure sync log is always finalized, even on unexpected errors
	console.error(`[App Catalog Sync] Unexpected error`, {
		exception: safeExceptionTopology(error),
	});
	try {
		await updateAppCatalogSyncLog(db, syncLogId, {
			status: "failed",
			completedAt: new Date().toISOString(),
			appsUpdated: totalInserted + totalUpdated,
			appsFailed: totalFailed,
			error: error instanceof Error ? error.message : String(error),
		});
	} catch (logError) {
		console.error(`[App Catalog Sync] Failed to update sync log:`, logError);
	}
	return {
		success: false,
		syncLogId,
		error: error instanceof Error ? error.message : String(error),
		appsDiscovered: progress.totalAppsDiscovered,
		appsInserted: totalInserted,
		appsUpdated: totalUpdated,
		appsFailed: totalFailed,
		filesProcessed: progress.filesProcessed,
	};
}
