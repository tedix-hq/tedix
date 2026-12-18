import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	createAppCatalogSyncLog,
	failRunningAppCatalogSyncLog,
	failStaleAppCatalogSyncLogs,
	getRecentAppCatalogSyncLogs,
	updateAppCatalogSyncLog,
} from "@tedix/db/queries/catalog/sync-logs";
import { catalogSyncTerminalFailure } from "../../../lib/catalog-sync-recovery";
import {
	isSupportedCatalogR2Path,
	loadCatalogMaintenancePolicy,
} from "../../../lib/catalog-sync-source";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ } from "../../orpc-authorization";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import { runClaudeRegistrySync } from "./claude-registry-sync";
import { fleetCatalogOs } from "./policy-quality";

export const syncClaudeRegistryCatalog = fleetCatalogOs.syncClaudeRegistry
	.use(AUTHZ.catalogWrite)
	.handler(async ({ context }) => {
		requireCatalogOperatorAccess(context);
		const { db, env } = context;
		return runClaudeRegistrySync(db, env);
	});

/**
 * Trigger catalog sync workflow
 * POST /catalog/sync
 *
 * Sync modes:
 * - full: Fetch the official registry
 * - r2: Read official registry JSON files from R2
 * - upload: Accept JSON data in request body (for small datasets)
 *
 * Supplier-specific ingestion is owned by private executable skills.
 * Use `source: "claude"` for the official Anthropic MCP Registry supplement.
 */
export const triggerSyncCatalog = fleetCatalogOs.triggerSync
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db, env } = context;
		const { r2Path, data, source, searchOnly = false } = input;
		const syncType = searchOnly ? "full" : input.syncType;
		if (searchOnly && (source || r2Path || data)) {
			return {
				success: false,
				syncLogId: "",
				message: "searchOnly cannot be combined with source, r2Path, or data",
			};
		}
		const syncStartedAt = new Date();
		// Repair stranded snapshot logs only from verified native terminal outcomes.
		// The deterministic instance id was introduced with snapshot imports.
		if (env.CATALOG_SYNC_WORKFLOW) {
			for (const log of await getRecentAppCatalogSyncLogs(db, 50)) {
				if (log.status !== "running" || !log.details?.snapshotKey) continue;
				try {
					const state = await (
						await env.CATALOG_SYNC_WORKFLOW.get(`catalog-snapshot-${log.id}`)
					).status();
					const failure = catalogSyncTerminalFailure(state);
					if (failure)
						await failRunningAppCatalogSyncLog(
							db,
							log.id,
							failure,
							new Date().toISOString(),
						);
				} catch (error) {
					console.error("[Catalog] Could not reconcile snapshot workflow", {
						syncLogId: log.id,
						exception: safeExceptionTopology(error),
					});
				}
			}
		}

		await failStaleAppCatalogSyncLogs(
			db,
			new Date(syncStartedAt.getTime() - 6 * 60 * 60 * 1000).toISOString(),
			syncStartedAt.toISOString(),
		);

		// Dispatch by source. "claude" reuses the registry sync (no r2Path
		// needed — fetched live from Claude's public MCP Registry API).
		if (!searchOnly && source === "claude") {
			const result = await runClaudeRegistrySync(db, env);
			return {
				success: result.success,
				syncLogId: result.syncLogId ?? "",
				workflowInstanceId: result.workflowInstanceId,
				message: result.message,
			};
		}
		// Validate input based on sync type. Supplier feeds use the snapshot import capability;
		// R2 imports are retained only for official registry maintenance.
		if (syncType === "r2" && !r2Path) {
			return {
				success: false,
				syncLogId: "",
				message: "R2 sync type requires r2Path parameter",
			};
		}
		if (
			syncType === "r2" &&
			r2Path &&
			!isSupportedCatalogR2Path(r2Path, await loadCatalogMaintenancePolicy(db))
		) {
			return {
				success: false,
				syncLogId: "",
				message:
					"R2 sync source is not enabled by the published catalog policy.",
			};
		}
		if (syncType === "upload" && !data) {
			return {
				success: false,
				syncLogId: "",
				message: "Upload sync type requires data parameter",
			};
		}

		// Detect source from R2 path prefix.
		const detectedSource = syncType === "r2" ? "claude" : null;

		// Create a sync log entry
		const syncLog = await createAppCatalogSyncLog(db, {
			syncType,
			startedAt: syncStartedAt.toISOString(),
			status: "running",
			source: detectedSource as typeof detectedSource,
			details: {
				searchOnly,
				r2Path: r2Path || null,
				hasUploadData: !!data,
			},
		});

		// Trigger the Cloudflare Workflow
		try {
			const workflow = env.CATALOG_SYNC_WORKFLOW;
			if (!workflow)
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: "CATALOG_SYNC_WORKFLOW binding not available",
				});
			const instance = await workflow.create({
				params: {
					syncType,
					r2Path,
					data,
					searchOnly,
					syncLogId: syncLog.id,
				},
			});
			console.log(
				`[Catalog] Workflow started: ${instance.id} for sync log: ${syncLog.id}`,
			);
			return {
				success: true,
				syncLogId: syncLog.id,
				workflowInstanceId: instance.id,
				message: `Sync workflow started with type: ${syncType}${r2Path ? ` from R2 path: ${r2Path}` : ""}`,
				filesQueued: r2Path ? [r2Path] : undefined,
			};
		} catch (error) {
			console.error("[Catalog] Failed to start sync workflow", {
				exception: safeExceptionTopology(error),
			});

			// Update sync log to failed status
			await updateAppCatalogSyncLog(db, syncLog.id, {
				status: "failed",
				completedAt: new Date().toISOString(),
				error:
					error instanceof Error ? error.message : "Failed to start workflow",
			});
			return {
				success: false,
				syncLogId: syncLog.id,
				workflowInstanceId: undefined,
				message: `Failed to start sync workflow: ${error instanceof Error ? error.message : "Unknown error"}`,
			};
		}
	});
