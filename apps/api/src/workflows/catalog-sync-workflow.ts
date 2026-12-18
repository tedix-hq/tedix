import {
	safeErrorMetadata,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import { seenPartCount } from "./catalog-snapshot-fingerprints";
import { snapshotBatchCount } from "./catalog-snapshot-parts";
/**
 * CatalogSyncWorkflow - Cloudflare Workflow for syncing Catalog
 *
 * Sync modes:
 * - r2: Read JSON files from R2 bucket (recommended for production)
 * - upload: Accept pre-fetched JSON data in request body (for small datasets)
 * - full: Fetch all apps from a live source directory API
 * - incremental: Fetch only changed apps (not implemented)
 *
 * Supported sources:
 * - Supplier snapshots: normalized inputs captured by private executable skills
 * - Claude: official Anthropic MCP Registry snapshots (supplemental metadata)
 *
 * Flow:
 * 1. Create sync log entry
 * 2. List/read JSON files from R2 or request body
 * 3. Auto-detect source from filename pattern
 * 4. Transform source format to common SyncCatalogAppInput
 * 5. Batch upsert (50 apps per batch for D1 compatibility)
 * 6. Detect removed apps (full sync only)
 * 7. Finalize sync log
 *
 * @see https://developers.cloudflare.com/workflows/
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { withCoreStoreSteps } from "./core-store-step";
import { listInstalledMcpCatalogApps } from "@tedix/db/queries/catalog/catalog-health-apps";
import { getCatalogSnapshotStats } from "@tedix/db/queries/catalog/scheduled-maintenance";
import {
	disableOrphanedCatalogApps,
	markStaleFeedStoreListingsAsRemoved,
	markStoreListingsAsRemoved,
	startCatalogSnapshotSyncLog,
	updateAppCatalogSyncLog,
} from "@tedix/db/queries/catalog/sync-logs";
import { refreshCatalogShadowedVariantChunk } from "@tedix/db/queries/catalog/vendor-variants";
import type { Source } from "@tedix/db/schema/catalog";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	catalogSourceForR2Path,
	loadCatalogMaintenancePolicy,
} from "../lib/catalog-sync-source";
import { normalizeCatalogAssets } from "./catalog-assets";
import {
	type R2FileBatchResult,
	detectSourceFromFilename,
	isCatalogSyncDeployReset,
	listR2Files,
	planCatalogFileBatchOffsets,
	processAndCheckpointR2FileBatch,
	processAndSyncUploadData,
} from "./catalog-sync-files";
import { reconcileSearch } from "./catalog-sync-search";
import {
	captureSnapshotArchive,
	keepSnapshotFingerprints,
	markUnchangedListingsSeen,
	syncSnapshotBatch,
} from "./catalog-sync-snapshot";
import { processBatch } from "./mcp-scan-batches";

const MCP_REFRESH_BATCH_SIZE = 5;
// Keep the persisted sync summary bounded; per-app events carry the full list.
const MAX_SYNC_LOG_TOOL_NAMES = 500;

async function refreshInstalledMcpSchemas(
	env: CloudflareEnv,
	db: DbClient,
	step: WorkflowStep,
	syncLogId: string,
) {
	const changes: Array<{
		catalogAppId: string;
		name: string;
		toolNames: string[];
	}> = [];
	let appsScanned = 0;
	let appsNotRefreshed = 0;
	let loggedTools = 0;
	let omittedToolChanges = 0;
	let afterId = "";

	for (let index = 0; ; index++) {
		const cursor = afterId;
		const batch = await step.do(
			`refresh-installed-mcp-schemas-${index}`,
			{ retries: { limit: 2, delay: "10 seconds" }, timeout: "5 minutes" },
			async () => {
				const rows = await listInstalledMcpCatalogApps(
					db,
					cursor,
					MCP_REFRESH_BATCH_SIZE,
				);
				const apps = rows.flatMap((app) =>
					app.mcpEndpointNormalized
						? [{ ...app, mcpEndpointNormalized: app.mcpEndpointNormalized }]
						: [],
				);
				const result = await processBatch(env, index, apps, 30_000, {
					liveToolsOnly: true,
				});
				const refreshes = result.toolSchemaRefreshes ?? [];
				for (const refresh of refreshes) {
					if (!refresh.refreshed || refresh.toolNames.length > 0)
						console.log({
							event: "catalog_sync.mcp_schema_refresh",
							syncLogId,
							...refresh,
						});
				}
				return {
					refreshes,
					nextAfterId:
						rows.length === MCP_REFRESH_BATCH_SIZE ? rows.at(-1)?.id : null,
				};
			},
		);
		for (const { refreshed, toolNames, ...app } of batch.refreshes) {
			appsScanned++;
			if (!refreshed) appsNotRefreshed++;
			const names = toolNames.slice(0, MAX_SYNC_LOG_TOOL_NAMES - loggedTools);
			if (names.length > 0) changes.push({ ...app, toolNames: names });
			loggedTools += names.length;
			omittedToolChanges += toolNames.length - names.length;
		}
		if (batch.nextAfterId == null) break;
		afterId = batch.nextAfterId;
	}

	return { appsScanned, appsNotRefreshed, changes, omittedToolChanges };
}

// ============================================================================
// Types
// ============================================================================

export type SyncType = "full" | "incremental" | "upload" | "r2";

export interface CatalogSyncWorkflowParams {
	/** Sync mode */
	syncType: SyncType;
	searchOnly?: boolean;
	/** R2 path to JSON file or folder (for r2 mode) */
	r2Path?: string;
	/** Live source dispatch for full syncs */
	source?: "claude" | "snapshot";
	snapshotKey?: string;
	snapshotFeed?: string;
	snapshotUpstreamUrl?: string;
	snapshotExpression?: string;
	snapshotProvenanceKey?: string;
	snapshotRemovalSources?: Source[];
	snapshotOwner?: string;
	snapshotInputHash?: string;
	/** For upload mode: pre-fetched JSON data */
	data?: Record<string, unknown>;
	/** Sync log ID (created before workflow starts) */
	syncLogId: string;
}

// ============================================================================
// Workflow Implementation
// ============================================================================

export class CatalogSyncWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	CatalogSyncWorkflowParams
> {
	private readonly R2_BATCH_SIZE = 25;

	async run(
		event: WorkflowEvent<CatalogSyncWorkflowParams>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		const {
			syncType,
			r2Path,
			data,
			syncLogId,
			source: liveSource,
			searchOnly = false,
		} = event.payload;

		console.log(
			`[App Catalog Sync] Starting ${syncType} sync, logId: ${syncLogId}`,
		);

		const db = coreDb(this.env);

		// Track results across files (store minimal data, not full apps array)
		let totalAppsDiscovered = 0;
		let totalInserted = 0;
		let totalUpdated = 0;
		let totalFailed = 0;
		const filesProcessed: string[] = [];
		const sourcesProcessed: Source[] = [];
		// Set by a snapshot import: search then refreshes only what it wrote.
		let changedSince: string | undefined;
		const allErrors: string[] = [];
		const sourceAppIds: Map<Source, string[]> = new Map();

		try {
			const registrySource =
				!searchOnly && r2Path
					? await step.do(
							"resolve-registry-source",
							{
								retries: { limit: 2, delay: "1 second" },
								timeout: "30 seconds",
							},
							async () => {
								const policy = await loadCatalogMaintenancePolicy(db);
								const source = catalogSourceForR2Path(r2Path, policy)?.source;
								if (source)
									await updateAppCatalogSyncLog(db, syncLogId, { source });
								return source ?? null;
							},
						)
					: null;
			// Step 0: Capture catalog state before sync for changelog diff
			const beforeStats = (await step.do(
				"capture-before-stats",
				{ retries: { limit: 2, delay: "1 second" }, timeout: "30 seconds" },
				async () => {
					// A same-id retry can start after the first dispatch failed.
					if (liveSource === "snapshot")
						await startCatalogSnapshotSyncLog(db, syncLogId);
					return getCatalogSnapshotStats(db);
				},
			)) as { total: number; mcpCount: number; enabledCount: number };

			if (searchOnly) {
				// Existing catalog is the input. No supplier capture or catalog writes.
			} else if (syncType === "r2") {
				// R2 mode: list and process files from R2 bucket
				if (!r2Path) {
					await this.failSync(
						db,
						syncLogId,
						"R2 mode requires r2Path parameter",
					);
					return {
						success: false,
						error: "R2 mode requires r2Path parameter",
						syncLogId,
					};
				}

				if (!registrySource) {
					await this.failSync(
						db,
						syncLogId,
						"R2 sync source is not enabled by the published catalog policy.",
					);
					return {
						success: false,
						error:
							"R2 sync source is not enabled by the published catalog policy.",
						syncLogId,
					};
				}

				// Step 1: List files in R2
				const fileListJson = await step.do(
					"list-r2-files",
					{
						retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
						timeout: "1 minute",
					},
					async () => {
						const files = await listR2Files(this.env, r2Path);
						return JSON.stringify(files);
					},
				);

				const r2Files = JSON.parse(fileListJson as string) as string[];
				console.log(
					`[App Catalog Sync] Found ${r2Files.length} files in R2: ${r2Files.join(", ")}`,
				);

				if (r2Files.length === 0) {
					await this.failSync(
						db,
						syncLogId,
						`No JSON files found at R2 path: ${r2Path}`,
					);
					return { success: false, error: "No JSON files found", syncLogId };
				}

				// Step 2: Process official registry files in bounded durable batches.
				// A registry file can contain hundreds of servers, and tool projection
				// performs multiple D1 operations per server. Keeping the whole file in
				// one step exceeded Cloudflare's five-minute attempt window.
				for (const filePath of r2Files) {
					const detectedSource = detectSourceFromFilename(filePath);
					if (!detectedSource) {
						console.log(
							`[App Catalog Sync] Skipping file (not a main data file): ${filePath}`,
						);
						continue;
					}

					const readablePath = filePath
						.slice(0, 64)
						.replace(/[^a-zA-Z0-9]/g, "_");
					const pathHash = (await sha256Hex(filePath)).slice(0, 16);
					const fileStepName = `sync-file-${readablePath}-${pathHash}`;
					const firstResult = (await step.do(
						`${fileStepName}-batch-0`,
						{
							retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
							timeout: "5 minutes",
						},
						async () => {
							return await processAndCheckpointR2FileBatch(
								this.env,
								db,
								syncLogId,
								filePath,
								detectedSource,
								0,
								this.R2_BATCH_SIZE,
								{
									appsDiscovered: totalAppsDiscovered,
									appsUpdated: totalInserted + totalUpdated,
									appsFailed: totalFailed,
								},
							);
						},
					)) as R2FileBatchResult;

					let fileInserted = firstResult.inserted;
					let fileUpdated = firstResult.updated;
					let fileFailed = firstResult.failed;
					const fileErrors = [...firstResult.errors];
					const batchOffsets = planCatalogFileBatchOffsets(
						firstResult.workItemsCount,
						this.R2_BATCH_SIZE,
					);

					for (const offset of batchOffsets.slice(1)) {
						const priorFileInserted = fileInserted;
						const priorFileUpdated = fileUpdated;
						const priorFileFailed = fileFailed;
						const batchResult = (await step.do(
							`${fileStepName}-batch-${offset}`,
							{
								retries: {
									limit: 2,
									delay: "5 seconds",
									backoff: "exponential",
								},
								timeout: "5 minutes",
							},
							async () => {
								return await processAndCheckpointR2FileBatch(
									this.env,
									db,
									syncLogId,
									filePath,
									detectedSource,
									offset,
									this.R2_BATCH_SIZE,
									{
										appsDiscovered: totalAppsDiscovered + firstResult.appsCount,
										appsUpdated:
											totalInserted +
											totalUpdated +
											priorFileInserted +
											priorFileUpdated,
										appsFailed: totalFailed + priorFileFailed,
									},
								);
							},
						)) as R2FileBatchResult;
						fileInserted += batchResult.inserted;
						fileUpdated += batchResult.updated;
						fileFailed += batchResult.failed;
						fileErrors.push(...batchResult.errors);
					}

					console.log(
						`[App Catalog Sync] Synced ${firstResult.filename}: ${firstResult.appsCount} apps in ${batchOffsets.length} batches (${fileInserted} inserted, ${fileUpdated} updated, ${fileFailed} failed)`,
					);

					totalAppsDiscovered += firstResult.appsCount;
					totalInserted += fileInserted;
					totalUpdated += fileUpdated;
					totalFailed += fileFailed;
					filesProcessed.push(firstResult.filename);
					if (!sourcesProcessed.includes(firstResult.source)) {
						sourcesProcessed.push(firstResult.source);
					}
					allErrors.push(...fileErrors.slice(0, 10));

					// Track source app IDs for removal detection
					const existingIds = sourceAppIds.get(firstResult.source) || [];
					sourceAppIds.set(firstResult.source, [
						...existingIds,
						...firstResult.sourceAppIds,
					]);
				}
			} else if (syncType === "full" && liveSource === "snapshot") {
				if (!event.payload.snapshotKey || !event.payload.snapshotProvenanceKey)
					throw new NonRetryableError(
						"Snapshot archive and provenance are required",
					);
				const snapshotKey = event.payload.snapshotKey;
				const provenanceKey = event.payload.snapshotProvenanceKey;
				const removalSources = event.payload.snapshotRemovalSources ?? [];
				const captureUrl = event.payload.snapshotUpstreamUrl;
				const captureExpression = event.payload.snapshotExpression;
				if (!captureUrl || !captureExpression || !this.env.BROWSER)
					throw new NonRetryableError(
						"Snapshot capture needs a source page, an expression and a browser",
					);
				const browser = this.env.BROWSER;
				const feed = event.payload.snapshotFeed ?? "snapshot";
				const owner = event.payload.snapshotOwner ?? "";
				const captured = await step.do(
					"capture-snapshot",
					{ retries: { limit: 2, delay: "30 seconds" }, timeout: "15 minutes" },
					async () => {
						return await captureSnapshotArchive(this.env, {
							snapshotKey,
							provenanceKey,
							owner,
							feed,
							captureUrl,
							captureExpression,
							browser,
							inputHash: event.payload.snapshotInputHash,
						});
					},
				);
				totalAppsDiscovered = captured.itemCount;
				changedSince = captured.startedAt;
				for (const source of captured.sources)
					if (!sourcesProcessed.includes(source)) sourcesProcessed.push(source);
				for (
					let index = 0;
					index < snapshotBatchCount(captured.changedCount);
					index++
				) {
					const result = await step.do(
						`sync-snapshot-batch-${index}`,
						{
							retries: { limit: 2, delay: "10 seconds" },
							timeout: "5 minutes",
						},
						async () => {
							return await syncSnapshotBatch(
								this.env,
								db,
								snapshotKey,
								provenanceKey,
								index,
							);
						},
					);
					totalInserted += result.inserted;
					totalUpdated += result.updated;
					for (const item of result.listings) {
						if (removalSources.includes(item.source)) {
							const ids = sourceAppIds.get(item.source) ?? [];
							ids.push(item.sourceAppId);
							sourceAppIds.set(item.source, ids);
						}
					}
				}
				// Unchanged listings are not rewritten, but stale-listing cleanup
				// must still see that the store lists them.
				const unchangedCount = captured.itemCount - captured.changedCount;
				for (let part = 0; part < seenPartCount(unchangedCount); part++) {
					// Removal reconciliation needs every listing id the store still
					// shows, unchanged ones included.
					const stillListed = await step.do(
						`mark-unchanged-seen-${part}`,
						{
							retries: { limit: 2, delay: "10 seconds" },
							timeout: "2 minutes",
						},
						async () => {
							return await markUnchangedListingsSeen(
								this.env,
								db,
								snapshotKey,
								part,
								removalSources,
							);
						},
					);
					for (const [source, sourceAppId] of stillListed) {
						const ids = sourceAppIds.get(source) ?? [];
						ids.push(sourceAppId);
						sourceAppIds.set(source, ids);
					}
				}
				// Every listing is now written or marked, so the next import may
				// compare against this run.
				await step.do(
					"keep-fingerprints",
					{ retries: { limit: 2, delay: "10 seconds" }, timeout: "1 minute" },
					async () => {
						await keepSnapshotFingerprints(this.env, snapshotKey, owner, feed);
					},
				);
				filesProcessed.push(snapshotKey);
			} else if (syncType === "upload") {
				// Upload mode: process data from request body in one step
				if (!data) {
					await this.failSync(
						db,
						syncLogId,
						"Upload mode requires data parameter",
					);
					return {
						success: false,
						error: "Upload mode requires data parameter",
						syncLogId,
					};
				}

				const resultJson = await step.do(
					"sync-upload-data",
					{
						retries: { limit: 2, delay: "5 seconds" },
						timeout: "10 minutes",
					},
					async () => {
						return await processAndSyncUploadData(this.env, data);
					},
				);

				const result = resultJson as {
					source: Source;
					appsCount: number;
					inserted: number;
					updated: number;
					failed: number;
					errors: string[];
					sourceAppIds: string[];
				};

				totalAppsDiscovered = result.appsCount;
				totalInserted = result.inserted;
				totalUpdated = result.updated;
				totalFailed = result.failed;
				filesProcessed.push("upload");
				sourcesProcessed.push(result.source);
				allErrors.push(...result.errors);
				sourceAppIds.set(result.source, result.sourceAppIds);
			} else {
				await this.failSync(
					db,
					syncLogId,
					`Sync type "${syncType}" not supported. Use "r2", "upload", or the supplier snapshot import API.`,
				);
				return { success: false, error: "Unsupported sync type", syncLogId };
			}

			console.log(
				`[App Catalog Sync] Total: ${totalAppsDiscovered} apps discovered, ${totalInserted} inserted, ${totalUpdated} updated`,
			);

			if (!searchOnly && totalAppsDiscovered === 0) {
				await this.failSync(db, syncLogId, "No apps found in data sources");
				return { success: false, error: "No apps found", syncLogId };
			}

			// Update sync log with discovered count and sources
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

			// Step 3: Detect removed apps per source
			let totalListingsRemoved = 0;
			let totalAppsDisabled = 0;

			for (const [source, ids] of sourceAppIds) {
				if (ids.length > 0) {
					const removedResult = await step.do(
						`detect-removals-${source}`,
						{
							retries: { limit: 2, delay: "2 seconds" },
							timeout: "2 minutes",
						},
						async () => {
							const removed =
								liveSource === "snapshot"
									? await markStaleFeedStoreListingsAsRemoved(
											db,
											source,
											event.payload.snapshotProvenanceKey!,
											ids,
										)
									: await markStoreListingsAsRemoved(db, source, ids);
							return { listingsRemoved: removed };
						},
					);

					const result = removedResult as { listingsRemoved: number };
					totalListingsRemoved += result.listingsRemoved;
					console.log(
						`[App Catalog Sync] Removed ${result.listingsRemoved} store listings for ${source}`,
					);
				}
			}

			// Disable orphaned apps (apps with no store listings)
			if (searchOnly || liveSource === "snapshot") {
				console.log(
					"[App Catalog Sync] Skipping orphan-disable pass for snapshot or search-only refresh",
				);
			} else {
				const orphanResult = await step.do(
					"disable-orphaned-apps",
					{
						retries: { limit: 2, delay: "2 seconds" },
						timeout: "1 minute",
					},
					async () => {
						const disabled = await disableOrphanedCatalogApps(db);
						return { appsDisabled: disabled };
					},
				);

				totalAppsDisabled = (orphanResult as { appsDisabled: number })
					.appsDisabled;
			}

			const mcpSchemaRefresh = searchOnly
				? null
				: await refreshInstalledMcpSchemas(this.env, db, step, syncLogId);

			// Recompute which vendor variants the public catalog list hides: sync
			// adds, updates and disables rows, which can move a vendor's canonical
			// card. Non-fatal; scheduled maintenance repeats it as a safety net.
			try {
				// Each pass has its own cursor. Flags need every sibling's current key.
				for (const phase of ["keys", "flags"] as const) {
					let afterId: string | null = "";
					for (let chunkIndex = 0; afterId !== null; chunkIndex++) {
						const cursor: string = afterId;
						const chunk = await step.do(
							`refresh-catalog-vendor-${phase}-${chunkIndex}`,
							{
								retries: { limit: 2, delay: "2 seconds" },
								timeout: "1 minute",
							},
							async () => {
								try {
									return await refreshCatalogShadowedVariantChunk(
										db,
										phase,
										cursor,
									);
								} catch (error) {
									console.warn(
										"[App Catalog Sync] Vendor refresh attempt failed",
										{
											phase,
											chunkIndex,
											exception: await safeErrorMetadata(error),
										},
									);
									throw error;
								}
							},
						);
						afterId = chunk.nextAfterId;
					}
				}
			} catch (error) {
				console.warn(
					"[App Catalog Sync] Shadowed-variant refresh failed (non-fatal)",
					{ exception: await safeErrorMetadata(error) },
				);
			}

			// Step 4: Compute changelog diff (before vs after)
			const changelog = (await step.do(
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
			)) as {
				before: { total: number; mcpCount: number; enabledCount: number };
				after: { total: number; mcpCount: number; enabledCount: number };
				netNewApps: number;
				netNewMcp: number;
				netNewEnabled: number;
				inserted: number;
				updated: number;
				removed: number;
				listingsRemoved: number;
				failed: number;
				syncedAt: string;
			};

			console.log(
				`[CatalogSync] Changelog: ${changelog.netNewApps >= 0 ? "+" : ""}${changelog.netNewApps} net apps (${changelog.inserted} new, ${changelog.updated} updated, ${changelog.removed} removed), ` +
					`MCP: ${changelog.netNewMcp >= 0 ? "+" : ""}${changelog.netNewMcp}, total: ${changelog.after.total}`,
			);

			// Step 5: Reconcile the enabled catalog into AI Search in bounded,
			// durable pages. The former all-catalog step exceeded Cloudflare's
			// five-minute attempt window once the catalog reached 2,722 apps.
			const search = await reconcileSearch(
				this.env,
				db,
				step,
				changelog.after.enabledCount,
				changedSince,
			);
			const success = !searchOnly || search.complete;
			// Step 6: Finalize sync log with changelog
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
										source: event.payload.snapshotFeed ?? "snapshot",
										upstreamUrl: event.payload.snapshotUpstreamUrl ?? "",
										snapshotOwner: event.payload.snapshotOwner ?? "",
										inputHash: event.payload.snapshotInputHash ?? "",
										snapshotKey: event.payload.snapshotKey ?? "",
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

			console.log(
				`[App Catalog Sync] Sync complete: ${totalInserted} inserted, ${totalUpdated} updated, ${totalAppsDisabled} disabled, ${totalFailed} failed`,
			);

			return {
				success,
				search,
				syncLogId,
				appsDiscovered: totalAppsDiscovered,
				appsInserted: totalInserted,
				appsUpdated: totalUpdated,
				appsRemoved: totalAppsDisabled,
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
				console.error(
					`[App Catalog Sync] Failed to update sync log:`,
					logError,
				);
			}
			return {
				success: false,
				syncLogId,
				error: error instanceof Error ? error.message : String(error),
				appsDiscovered: totalAppsDiscovered,
				appsInserted: totalInserted,
				appsUpdated: totalUpdated,
				appsFailed: totalFailed,
				filesProcessed,
			};
		}
	}

	/**
	 * Helper to fail sync with error
	 */
	private async failSync(db: DbClient, syncLogId: string, error: string) {
		await updateAppCatalogSyncLog(db, syncLogId, {
			status: "failed",
			completedAt: new Date().toISOString(),
			error,
		});
	}
}
