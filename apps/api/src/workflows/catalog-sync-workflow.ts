import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { coreDb } from "@tedix/db/core-store/scope";
import { isCatalogSyncDeployReset } from "./catalog-sync-files";
import {
	listCatalogSyncFiles,
	syncCatalogR2Files,
	syncCatalogSnapshot,
	syncCatalogUpload,
} from "./catalog-sync-handlers";
import {
	captureCatalogBeforeStats,
	computeCatalogChangelog,
	failCatalogSync,
	finalizeCatalogSync,
	recordUnexpectedCatalogSyncError,
	resolveCatalogRegistrySource,
	updateCatalogSyncProgress,
} from "./catalog-sync-log-steps";
import {
	reconcileCatalogRemovals,
	refreshCatalogVendorVariants,
} from "./catalog-sync-maintenance";
import { refreshInstalledMcpSchemas } from "./catalog-sync-mcp-refresh";
import { reconcileSearch } from "./catalog-sync-search";
import type {
	CatalogSyncProgress,
	CatalogSyncWorkflowParams,
} from "./catalog-sync-types";
import { withCoreStoreSteps } from "./core-store-step";

export class CatalogSyncWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	CatalogSyncWorkflowParams
> {
	async run(
		event: WorkflowEvent<CatalogSyncWorkflowParams>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		const payload = event.payload;
		const {
			syncType,
			r2Path,
			data,
			syncLogId,
			source: liveSource,
			searchOnly = false,
		} = payload;

		console.log(
			`[App Catalog Sync] Starting ${syncType} sync, logId: ${syncLogId}`,
		);

		const db = coreDb(this.env);
		const progress: CatalogSyncProgress = {
			totalAppsDiscovered: 0,
			totalInserted: 0,
			totalUpdated: 0,
			totalFailed: 0,
			filesProcessed: [],
			sourcesProcessed: [],
			allErrors: [],
			sourceAppIds: new Map(),
		};
		// Set by a snapshot import: search then refreshes only what it wrote.
		let changedSince: string | undefined;

		try {
			const registrySource =
				!searchOnly && r2Path
					? await resolveCatalogRegistrySource(db, step, syncLogId, r2Path)
					: null;
			const beforeStats = await captureCatalogBeforeStats(db, step, payload);

			if (searchOnly) {
				// Existing catalog is the input. No supplier capture or catalog writes.
			} else if (syncType === "r2") {
				if (!r2Path)
					return await failCatalogSync(
						db,
						syncLogId,
						"R2 mode requires r2Path parameter",
					);
				if (!registrySource)
					return await failCatalogSync(
						db,
						syncLogId,
						"R2 sync source is not enabled by the published catalog policy.",
					);

				const files = await listCatalogSyncFiles(this.env, step, r2Path);
				if (files.length === 0)
					return await failCatalogSync(
						db,
						syncLogId,
						"No JSON files found",
						`No JSON files found at R2 path: ${r2Path}`,
					);

				await syncCatalogR2Files(
					this.env,
					db,
					step,
					syncLogId,
					files,
					progress,
				);
			} else if (syncType === "full" && liveSource === "snapshot") {
				changedSince = await syncCatalogSnapshot(
					this.env,
					db,
					step,
					payload,
					progress,
				);
			} else if (syncType === "upload") {
				if (!data)
					return await failCatalogSync(
						db,
						syncLogId,
						"Upload mode requires data parameter",
					);
				await syncCatalogUpload(this.env, step, data, progress);
			} else {
				return await failCatalogSync(
					db,
					syncLogId,
					"Unsupported sync type",
					`Sync type "${syncType}" not supported. Use "r2", "upload", or the supplier snapshot import API.`,
				);
			}

			const {
				totalAppsDiscovered,
				totalInserted,
				totalUpdated,
				totalFailed,
				filesProcessed,
			} = progress;
			console.log(
				`[App Catalog Sync] Total: ${totalAppsDiscovered} apps discovered, ${totalInserted} inserted, ${totalUpdated} updated`,
			);

			if (!searchOnly && totalAppsDiscovered === 0)
				return await failCatalogSync(
					db,
					syncLogId,
					"No apps found",
					"No apps found in data sources",
				);

			await updateCatalogSyncProgress(
				db,
				step,
				syncLogId,
				registrySource,
				progress,
			);
			const removals = await reconcileCatalogRemovals(
				db,
				step,
				progress.sourceAppIds,
				payload,
			);
			const mcpSchemaRefresh = searchOnly
				? null
				: await refreshInstalledMcpSchemas(this.env, db, step, syncLogId);
			await refreshCatalogVendorVariants(db, step);

			const changelog = await computeCatalogChangelog(
				db,
				step,
				beforeStats,
				progress,
				removals,
			);
			console.log(
				`[CatalogSync] Changelog: ${changelog.netNewApps >= 0 ? "+" : ""}${changelog.netNewApps} net apps (${changelog.inserted} new, ${changelog.updated} updated, ${changelog.removed} removed), ` +
					`MCP: ${changelog.netNewMcp >= 0 ? "+" : ""}${changelog.netNewMcp}, total: ${changelog.after.total}`,
			);

			const search = await reconcileSearch(
				this.env,
				db,
				step,
				changelog.after.enabledCount,
				changedSince,
			);
			const success = !searchOnly || search.complete;
			await finalizeCatalogSync(db, step, payload, progress, {
				removals,
				changelog,
				search,
				mcpSchemaRefresh,
				success,
			});

			console.log(
				`[App Catalog Sync] Sync complete: ${totalInserted} inserted, ${totalUpdated} updated, ${removals.totalAppsDisabled} disabled, ${totalFailed} failed`,
			);

			return {
				success,
				search,
				syncLogId,
				appsDiscovered: totalAppsDiscovered,
				appsInserted: totalInserted,
				appsUpdated: totalUpdated,
				appsRemoved: removals.totalAppsDisabled,
				appsFailed: totalFailed,
				filesProcessed,
				changelog: {
					before: changelog.before,
					after: changelog.after,
					netNewApps: changelog.netNewApps,
					netNewMcp: changelog.netNewMcp,
					netNewEnabled: changelog.netNewEnabled,
				},
			};
		} catch (error) {
			if (isCatalogSyncDeployReset(error)) {
				console.warn(
					"[App Catalog Sync] Deployment reset interrupted this attempt; allowing Workflow replay",
				);
				throw error;
			}
			return recordUnexpectedCatalogSyncError(db, syncLogId, progress, error);
		}
	}
}
