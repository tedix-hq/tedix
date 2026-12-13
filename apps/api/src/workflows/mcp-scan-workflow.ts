/**
 * McpScanWorkflow - Cloudflare Workflow for daily MCP scans
 *
 * Orchestrates scans for apps in the catalog:
 * 1. Fetch apps needing scans from D1
 * 2. Connect directly to MCP servers using the lib/mcp-client
 * 3. Update catalog app health metrics
 * 4. Insert health history records
 * 5. Sync discovered MCP tools, resources, resource templates, and prompts
 *
 * Uses direct MCP client instead of Agents SDK to avoid:
 * - State management issues from workflow context
 * - "Missing namespace or room headers" errors
 * - "Server state never appeared after connection" issues
 *
 * @see https://developers.cloudflare.com/workflows/
 * @see apps/api/src/lib/mcp-client.ts for the direct MCP client
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { coreDb } from "@tedix/db/core-store/scope";
import { hashMcpEndpoint } from "@tedix/db/queries/catalog/endpoint-normalization";
import {
	getCatalogAppsNeedingScan,
	getCatalogScanBacklogSummary,
} from "@tedix/db/queries/catalog/health-metrics";
import { refreshCatalogShadowedVariantsForApps } from "@tedix/db/queries/catalog/vendor-variants";
import {
	completeWorkflowRunRecord,
	createWorkflowRunRecord,
} from "@tedix/db/queries/workflow-runs";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeErrorMetadata } from "../lib/safe-log-metadata";
import { withCoreStoreSteps } from "./core-store-step";
import type { AppScanInfo } from "./mcp-scan-app";
import {
	type BatchResult,
	processBatch,
	splitIntoBatches,
} from "./mcp-scan-batches";
import { summarizeMcpScanThroughput } from "./mcp-scan-concurrency";

export interface McpScanWorkflowParams {
	/** Max backlog apps (default: 25); the published provider cohort is additional. */
	limit?: number;
	/** Max age in hours before re-scanning (default: 24) */
	maxAgeHours?: number;
	/** Published provider cohort merged into the same scan selection. */
	frequentProviderSlugs?: string[];
	/** Timeout per scan in ms (default: 30000) */
	timeout?: number;
	/** Force rescan specific apps regardless of age */
	catalogAppIds?: string[];
	/** Force rescan by catalog slug, e.g. Ship after it releases that app's server */
	catalogAppSlugs?: string[];
}

// ============================================================================
// Workflow Implementation
// ============================================================================

export class McpScanWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	McpScanWorkflowParams
> {
	/** Maximum concurrent endpoint work; workflow batches remain sequential. */
	private readonly BATCH_SIZE = 5;

	async run(event: WorkflowEvent<McpScanWorkflowParams>, step: WorkflowStep) {
		step = withCoreStoreSteps(this.env, step);
		const payload = event.payload ?? {};
		const {
			limit = 25,
			maxAgeHours = 24,
			timeout = 30000,
			catalogAppIds,
			catalogAppSlugs,
		} = payload;
		const targets = [...(catalogAppIds ?? []), ...(catalogAppSlugs ?? [])];

		console.log(
			`[MCP Scan] Starting workflow: limit=${limit}, maxAgeHours=${maxAgeHours}, timeout=${timeout}ms` +
				(targets.length ? `, targets=${targets.length}` : ""),
		);

		const db = coreDb(this.env);
		const ledgerId = await step.do("record workflow start", async () => {
			const ledger = await createWorkflowRunRecord(db, {
				workflowType: "mcp_scan",
				workflowId: event.instanceId,
				trigger: targets.length ? "operator" : "cron",
				target:
					targets.length === 1
						? targets[0]
						: targets.length
							? `${targets.length} catalog apps`
							: null,
			});
			return ledger.id;
		});

		try {
			// Step 1: Fetch apps needing scans (minimal fields to avoid 1MiB limit)
			const appsJson = await step.do(
				"fetch-apps-needing-scan",
				{
					retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
					timeout: "2 minutes",
				},
				async () => {
					const fullApps = await getCatalogAppsNeedingScan(db, {
						limit,
						maxAgeHours,
						catalogAppIds,
						catalogAppSlugs,
						frequentProviderSlugs: payload.frequentProviderSlugs,
					});

					// Extract only the fields needed for scanning (avoids 1MiB step output limit)
					// Compute missing endpoint hashes on the fly instead of silently dropping apps
					const minimalApps: AppScanInfo[] = [];
					for (const app of fullApps) {
						if (!app.mcpEndpointNormalized) continue;
						const hash =
							app.mcpEndpointHash ??
							(await hashMcpEndpoint(app.mcpEndpointNormalized));
						minimalApps.push({
							id: app.id,
							name: app.name,
							baseUrl: app.baseUrl ?? null,
							mcpEndpointNormalized: app.mcpEndpointNormalized,
							mcpEndpointHash: hash,
							toolSource: app.toolSource,
							healthStatus: app.healthStatus ?? null,
							scanAuthHeaders: app.scanAuthHeaders ?? null,
							scanConnectionId: app.scanConnectionId ?? null,
							scanConnectionHeader: app.scanConnectionHeader ?? null,
							scanConnectionTemplate: app.scanConnectionTemplate ?? null,
							scanOrganizationId: app.scanOrganizationId ?? null,
							scanClientCredentialsTokenUrl:
								app.scanClientCredentialsTokenUrl ?? null,
							protocolVersion: app.protocolVersion ?? null,
							supportsResources: app.supportsResources ?? null,
							supportsPrompts: app.supportsPrompts ?? null,
							supportsSampling: app.supportsSampling ?? null,
							supportsRoots: app.supportsRoots ?? null,
						});
					}

					console.log(
						`[MCP Scan] Found ${minimalApps.length} apps needing scan (${fullApps.length} total, filtered for valid endpoints)`,
					);
					return JSON.stringify(minimalApps);
				},
			);

			const apps = JSON.parse(appsJson as string) as AppScanInfo[];

			if (apps.length === 0) {
				const scanBacklog = await step.do("summarize-scan-backlog", async () =>
					getCatalogScanBacklogSummary(db, {
						maxAgeHours,
					}),
				);
				console.log(
					`[MCP Scan] No actionable apps need scans; stale=${scanBacklog.staleOver24h}, skipped auth=${scanBacklog.skippedRequiresAuth}, skipped blocked=${scanBacklog.skippedBlocked}`,
				);
				const result = {
					success: true,
					message: "No actionable apps need scans",
					targeted: 0,
					appsChecked: 0,
					scanBacklog,
				};
				await step.do("record workflow completion", async () => {
					await completeWorkflowRunRecord(db, ledgerId, {
						status: "completed",
						totalCount: 0,
						successCount: 0,
						errorCount: 0,
						output: toJsonRecord(result),
					});
				});
				return result;
			}

			// Step 2: Process apps in batches
			const batches = splitIntoBatches(apps, this.BATCH_SIZE);
			const batchResults: BatchResult[] = [];

			console.log(
				`[MCP Scan] Processing ${batches.length} batches of up to ${this.BATCH_SIZE} apps`,
			);

			for (let i = 0; i < batches.length; i++) {
				const batch = batches[i];
				if (!batch || batch.length === 0) continue;

				const batchResult = await step.do(
					`scan-batch-${i}`,
					{
						retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
						timeout: "5 minutes",
					},
					async () => {
						return processBatch(this.env, i, batch, timeout);
					},
				);

				batchResults.push(batchResult as BatchResult);

				const result = batchResult as BatchResult;
				console.log(
					`[MCP Scan] Batch ${i + 1}/${batches.length}: ${result.checked} scanned, ${result.healthy} healthy, ${result.unhealthy} unhealthy, ${result.blocked} blocked`,
				);
			}

			// Aggregate results
			const totalChecked = batchResults.reduce((sum, r) => sum + r.checked, 0);
			const totalHealthy = batchResults.reduce((sum, r) => sum + r.healthy, 0);
			const totalUnhealthy = batchResults.reduce(
				(sum, r) => sum + r.unhealthy,
				0,
			);
			const totalBlocked = batchResults.reduce((sum, r) => sum + r.blocked, 0);
			const totalErrors = batchResults.reduce(
				(sum, r) => sum + r.errors.length,
				0,
			);
			const allErrors = batchResults.flatMap((r) => r.errors);
			// Refresh the affected vendor groups after all inventory writes.
			const shadowedVariants = { flagged: 0, cleared: 0 };
			let refreshFailed = false;
			for (const [batchIndex, batch] of batches.entries()) {
				try {
					const refreshed = await step.do(
						`refresh-scanned-vendor-groups-${batchIndex}`,
						{ retries: { limit: 2, delay: "5 seconds" }, timeout: "1 minute" },
						async () => {
							try {
								return await refreshCatalogShadowedVariantsForApps(
									db,
									batch.map((app) => app.id),
								);
							} catch (error) {
								// Workflow RPC can drop the database cause before the final catch.
								console.warn("[MCP Scan] Vendor group refresh attempt failed", {
									batchIndex,
									exception: await safeErrorMetadata(error),
								});
								throw error;
							}
						},
					);
					shadowedVariants.flagged += refreshed.flagged;
					shadowedVariants.cleared += refreshed.cleared;
				} catch (error) {
					refreshFailed = true;
					console.warn(
						"[MCP Scan] Shadowed-variant refresh failed (non-fatal)",
						{ batchIndex, exception: await safeErrorMetadata(error) },
					);
				}
			}
			const scanBacklog = await step.do(
				"summarize-scan-backlog-after-run",
				async () =>
					getCatalogScanBacklogSummary(db, {
						maxAgeHours,
					}),
			);

			console.log(
				`[MCP Scan] Workflow complete: ${totalChecked} scanned, ${totalHealthy} healthy, ${totalUnhealthy} unhealthy, ${totalBlocked} blocked, ${totalErrors} errors`,
			);

			const throughput = summarizeMcpScanThroughput({
				batchConcurrency: this.BATCH_SIZE,
				batchDurationsMs: batchResults.map((batch) => batch.durationMs),
				checked: totalChecked,
				dueNow: scanBacklog.dueNow,
			});
			const result = {
				success: totalErrors === 0,
				// Named apps found; callers that named apps check it before appsChecked.
				targeted: targets.length ? apps.length : 0,
				appsChecked: totalChecked,
				healthy: totalHealthy,
				unhealthy: totalUnhealthy,
				blocked: totalBlocked,
				errors: totalErrors,
				errorDetails: allErrors.slice(0, 20), // Keep first 20 errors
				batches: batches.length,
				scanBacklog,
				throughput,
				shadowedVariants: refreshFailed ? null : shadowedVariants,
			};
			await step.do("record workflow completion", async () => {
				await completeWorkflowRunRecord(db, ledgerId, {
					status: totalErrors > 0 ? "failed" : "completed",
					totalCount: totalChecked + totalErrors,
					successCount: totalChecked,
					errorCount: totalErrors,
					error: totalErrors > 0 ? allErrors.slice(0, 20).join("\n") : null,
					output: toJsonRecord({
						summary: `${totalChecked} app(s) scanned: ${totalHealthy} healthy/degraded, ${totalUnhealthy} unhealthy, ${totalBlocked} blocked, ${totalErrors} error(s).`,
						healthy: totalHealthy,
						unhealthy: totalUnhealthy,
						blocked: totalBlocked,
						batches: batches.length,
						scanBacklog,
						throughput,
						errorDetails: allErrors.slice(0, 20),
					}),
				});
			});
			return result;
		} catch (error) {
			await step.do("record workflow failure", async () => {
				await completeWorkflowRunRecord(db, ledgerId, {
					status: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
			});
			throw error;
		}
	}
}
