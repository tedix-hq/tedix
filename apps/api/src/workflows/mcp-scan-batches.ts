import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";
import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { listBaseAppsForCatalogApp } from "@tedix/db/queries/apps";
import {
	resolveDriftReport,
	saveDriftReport,
} from "@tedix/db/queries/catalog/drift-reports";
import { insertCatalogHealthHistory } from "@tedix/db/queries/catalog/health-history";
import {
	recordCatalogScanFailure,
	updateCatalogAppHealthMetrics,
} from "@tedix/db/queries/catalog/catalog-health-apps";
import { classifyError, scanFailureReason } from "./mcp-scan-errors";
import {
	syncCatalogMcpPrompts,
	syncCatalogMcpResources,
	syncCatalogMcpResourceTemplates,
} from "@tedix/db/queries/catalog/catalog-surface-sync";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { syncCatalogMcpSkills } from "@tedix/db/queries/catalog/mcp-skills";
import type { FirstPartyRelease } from "@tedix/db/queries/catalog/catalog-mcp-auth";
import { syncCatalogToolsToApp } from "@tedix/db/queries/catalog/sync-tools-to-app";
import {
	isTedixHostedMcpEndpoint,
	shouldProjectCatalogToolsFromBaseApp,
} from "@tedix/db/queries/catalog/tool-source-policy";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	getOrCreateCatalogVectorClient,
	upsertCatalogApp,
} from "@tedix/db/vector/catalog";
import { releaseOnExit } from "@tedix/worker-kit/rpc-lifetime";
import {
	createCatalogScanFetch,
	resolveCatalogBuilderSite,
} from "../lib/catalog-internal-scan";
import {
	publishMcpListChangedEvents,
	purgeMcpAggregateCache,
} from "../lib/mcp-cache-invalidation";
import { publishMcpCatalogInventoryEvents } from "../lib/mcp-subscription-events";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { verifyFirstPartyToolRelease } from "../services/first-party-tool-release";
import { ensurePendingToolReviewApprovals } from "../services/tool-review-approvals";
import { scanApp } from "./mcp-scan-app";
import { runMcpScanBatchConcurrently } from "./mcp-scan-concurrency";
import {
	isScanListAuthoritative,
	type McpScanInventoryList,
} from "./mcp-scan-diagnostics";
import { projectApp } from "./mcp-scan-project-app";
import type { AppScanInfo, ScanResultWithCompleteness } from "./mcp-scan-types";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export interface BatchResult {
	batchIndex: number;
	durationMs: number;
	checked: number;
	healthy: number;
	unhealthy: number;
	blocked: number;
	errors: string[];
	unhealthyApps: McpScanUnhealthyApp[];
	toolSchemaRefreshes?: ToolSchemaRefresh[];
}

type ToolSchemaRefresh = {
	catalogAppId: string;
	name: string;
	refreshed: boolean;
	toolNames: string[];
};

export interface McpScanUnhealthyApp {
	id: string;
	name: string;
	failureClass: string;
	httpStatus?: number;
}

const MAX_LOGGED_UNHEALTHY_APPS = 10;

/** Error messages can echo endpoint URLs, so only a class and status leave this module. */
export function describeUnhealthyApp(
	app: Pick<AppScanInfo, "id" | "name">,
	result: { errorClass?: string | null; errorMessage?: string | null },
): McpScanUnhealthyApp {
	const errorClass = result.errorClass ?? "unknown";
	const status = result.errorMessage?.match(
		/\bHTTP (\d{3})\b|status code \(?(\d{3})\)?/i,
	);
	const httpStatus = status ? Number(status[1] ?? status[2]) : undefined;
	return {
		id: app.id,
		name: app.name,
		failureClass:
			errorClass === "unknown" && httpStatus ? "http_status" : errorClass,
		...(httpStatus ? { httpStatus } : {}),
	};
}

export function summarizeMcpScanCompletion(batchResults: BatchResult[]) {
	const sum = (pick: (r: BatchResult) => number) =>
		batchResults.reduce((total, r) => total + pick(r), 0);
	return {
		event: "mcp_scan.completed" as const,
		scanned: sum((r) => r.checked),
		healthy: sum((r) => r.healthy),
		unhealthy: sum((r) => r.unhealthy),
		blocked: sum((r) => r.blocked),
		errors: sum((r) => r.errors.length),
		unhealthyServers: batchResults
			.flatMap((r) => r.unhealthyApps)
			.slice(0, MAX_LOGGED_UNHEALTHY_APPS),
	};
}

interface CatalogBaseAppRow {
	id: string;
	organizationId: string;
	name: string;
	metadata: unknown;
}

export function catalogBaseAppAutoSyncEnabled(metadata: unknown): boolean {
	const parsed = asRecord(metadata);
	const mcpConfig =
		parsed?.mcpConfig && typeof parsed.mcpConfig === "object"
			? (parsed.mcpConfig as Record<string, unknown>)
			: null;
	return mcpConfig?.autoSync !== false;
}

/**
 * Split apps into batches for rate limiting
 */
export function splitIntoBatches(
	apps: AppScanInfo[],
	batchSize: number,
): AppScanInfo[][] {
	const batches: AppScanInfo[][] = [];
	for (let i = 0; i < apps.length; i += batchSize) {
		batches.push(apps.slice(i, i + batchSize));
	}
	return batches;
}

/**
 * Process a batch of apps using direct MCP client
 */
export async function processBatch(
	env: CloudflareEnv,
	batchIndex: number,
	apps: AppScanInfo[],
	timeout: number,
	options: { liveToolsOnly?: boolean } = {},
): Promise<BatchResult> {
	const startedAt = Date.now();
	const db = coreDb(env);
	let checked = 0;
	let healthy = 0;
	let unhealthy = 0;
	let blocked = 0;
	const errors: string[] = [];
	const unhealthyApps: McpScanUnhealthyApp[] = [];
	const toolSchemaRefreshes: ToolSchemaRefresh[] = [];

	await runMcpScanBatchConcurrently(apps, async (app) => {
		const changedToolNames = new Set<string>();
		let toolsRefreshed = false;
		let stage = "scan";
		let checkedAt = new Date().toISOString();
		try {
			const fetchFn = createCatalogScanFetch(
				app.mcpEndpointNormalized,
				env,
				() =>
					resolveCatalogBuilderSite(db, {
						catalogAppId: app.id,
						organizationId: app.scanOrganizationId,
					}),
			);
			const result =
				fetchFn ||
				isTedixHostedMcpEndpoint(app.mcpEndpointNormalized) ||
				!shouldProjectCatalogToolsFromBaseApp(app)
					? await scanApp(env, app, timeout, fetchFn)
					: await projectApp(app, db);

			// Not configured to be scanned: keep the last recorded health.
			if ((result as ScanResultWithCompleteness).skipped) return;

			checkedAt = result.checkedAt;
			stage = "health";
			const scanFailure =
				result.errorClass || result.status === "unhealthy"
					? scanFailureReason(
							result.errorClass === "unknown"
								? classifyError(result.errorMessage)
								: result.errorClass,
						)
					: undefined;
			if (scanFailure)
				console.warn(`[MCP Scan] Scan result: ${scanFailure}`, {
					appId: app.id,
					reason: scanFailure,
				});
			await updateCatalogAppHealthMetrics(db, app.id, {
				...result,
				scanFailure,
				errorMessage: scanFailure,
			});

			// Insert health history record
			await insertCatalogHealthHistory(db, {
				catalogAppId: app.id,
				checkedAt: result.checkedAt,
				status: result.status,
				connectTimeMs: result.connectTimeMs ?? null,
				totalTimeMs: result.totalTimeMs ?? null,
				transportUsed: result.transportUsed ?? null,
				authState: result.authState ?? null,
				serverVersion: result.serverVersion ?? null,
				toolCount: result.toolCount ?? null,
				resourceCount: result.resourceCount ?? null,
				promptCount: result.promptCount ?? null,
				errorMessage: scanFailure ?? null,
				errorClass: result.errorClass ?? null,
			});

			// Sync MCP tools/resources/prompts when a scan returned an
			// authoritative list. Empty arrays intentionally mark stale rows removed.
			//
			// ...but ONLY when the scan was actually authorized. A credential-starved
			// scan is not authoritative about inventory: when `initialize` succeeds and
			// `tools/list` 401s, the client returns `tools: []` (partialAuth), and the
			// "empty array = authoritative removal" rule above would read that as "the
			// server has no tools" and soft-remove EVERY row. `syncCatalogMcpTools`
			// also defaults to mode "full", which re-normalizes a missing inputSchema
			// to EMPTY_TOOL_INPUT_SCHEMA — so a degraded auth response can silently
			// replace good schemas with `{properties:{}}` for every org consuming this
			// global catalog app. Skip the write and leave the last known-good
			// inventory in place; health columns above still record `requires_auth`.
			const listsTruncated = (result as ScanResultWithCompleteness)
				.listsTruncated;
			const authoritative = (list: McpScanInventoryList) =>
				isScanListAuthoritative(result.status, list, listsTruncated);
			if (listsTruncated && Object.values(listsTruncated).some(Boolean)) {
				console.warn(
					`[McpScan] ${app.name} (${app.id}): one or more MCP lists were incomplete; preserving their last-known inventory.`,
				);
			}
			stage = "catalog tools";
			let baseAppSync: { ok: true } | { ok: false; error: unknown } = {
				ok: true,
			};
			// A WAF-blocked scan can return a public manifest instead of tools/list.
			const hasLiveTools =
				result.status === "healthy" || result.status === "degraded";
			if (
				Array.isArray(result.tools) &&
				authoritative("tools") &&
				(!options.liveToolsOnly || hasLiveTools)
			) {
				const toolSync = await syncCatalogMcpTools(db, app.id, result.tools);
				for (const drift of toolSync.drifts) {
					if (drift.driftType === "schema_changed")
						changedToolNames.add(drift.toolName);
				}
				if (toolSync.drifts.length > 0) {
					const parts: string[] = [];
					if (toolSync.added) parts.push(`${toolSync.added} added`);
					if (toolSync.removed) parts.push(`${toolSync.removed} removed`);
					if (toolSync.updated) parts.push(`${toolSync.updated} changed`);
					await saveDriftReport(db, {
						catalogAppId: app.id,
						catalogAppName: app.name,
						addedTools: toolSync.added,
						removedTools: toolSync.removed,
						changedTools: toolSync.updated,
						drifts: toolSync.drifts,
						summary: `Drift detected for ${app.name}: ${parts.join(", ")}`,
					});
				} else {
					await resolveDriftReport(db, app.id);
				}
				// Existing reviews may be stale even when upstream has no new drift.
				if (app.toolSource === "upstream_mcp") {
					stage = "installed tools";
					// Report a failed base-app sync only after the inventory below syncs.
					baseAppSync = await syncAutoSyncBaseApps(
						env,
						db,
						app,
						changedToolNames,
						fetchFn
							? await verifyFirstPartyToolRelease(
									app.mcpEndpointNormalized,
									env,
								)
							: undefined,
					).then(
						() => ({ ok: true }) as const,
						(error: unknown) => ({ ok: false, error }) as const,
					);
				}
				toolsRefreshed = baseAppSync.ok;
			}

			stage = "inventory";
			let resourceListChanged = false;
			let promptListChanged = false;
			// Same authority rule as tools: an auth-gated list is not evidence of
			// absence, so it must not soft-remove the existing inventory.
			if (Array.isArray(result.resources) && authoritative("resources")) {
				const resourceSync = await syncCatalogMcpResources(
					db,
					app.id,
					result.resources.map(({ _meta, ...resource }) => ({
						...resource,
						...(_meta == null ? {} : { _meta: toJsonRecord(_meta) }),
					})),
				);
				resourceListChanged =
					resourceSync.added > 0 ||
					resourceSync.updated > 0 ||
					resourceSync.removed > 0;
			}

			if (
				Array.isArray(result.resourceTemplates) &&
				authoritative("resourceTemplates")
			) {
				const templateSync = await syncCatalogMcpResourceTemplates(
					db,
					app.id,
					result.resourceTemplates.map(({ _meta, ...template }) => ({
						...template,
						...(_meta == null ? {} : { _meta: toJsonRecord(_meta) }),
					})),
				);
				resourceListChanged ||=
					templateSync.added > 0 ||
					templateSync.updated > 0 ||
					templateSync.removed > 0;
			}

			if (Array.isArray(result.prompts) && authoritative("prompts")) {
				const promptSync = await syncCatalogMcpPrompts(
					db,
					app.id,
					result.prompts,
				);
				promptListChanged =
					promptSync.added > 0 ||
					promptSync.updated > 0 ||
					promptSync.removed > 0;
			}
			// A skills/list response can be semantically partial even when cursor
			// pagination is exhausted. Persist observed manifests, never removals.
			const observedSkills = (result as ScanResultWithCompleteness).skills;
			if (Array.isArray(observedSkills)) {
				await syncCatalogMcpSkills(
					db,
					app.id,
					observedSkills.map((skill) => ({
						skillUri: skill.uri,
						frontmatter: toJsonRecord(skill.frontmatter),
						resources: skill.resources,
					})),
				);
			}
			stage = "notifications";
			await publishMcpCatalogInventoryEvents({
				db,
				env,
				catalogAppId: app.id,
				resourceListChanged,
				promptListChanged,
			});

			// Update vector index with latest health/tool metadata (best-effort)
			try {
				const vectorClient = await getOrCreateCatalogVectorClient(env);
				using _released = releaseOnExit(vectorClient);
				if (vectorClient) {
					await upsertCatalogApp(vectorClient, {
						id: app.id,
						name: app.name,
						healthStatus: result.status,
						mcpToolCount: result.toolCount ?? 0,
						mcpEndpointNormalized: app.mcpEndpointNormalized,
						connectorType: "MCP",
					});
				}
			} catch (vectorError) {
				// Non-critical — vector sync is best-effort
				console.warn(`[MCP Scan] Vector upsert failed for ${app.name}`, {
					exception: safeExceptionTopology(vectorError),
				});
			}

			if (!baseAppSync.ok) {
				stage =
					baseAppSync.error instanceof ToolSyncRejection
						? "tool rejection"
						: "installed tools";
				throw baseAppSync.error;
			}
			checked++;
			if (result.status === "healthy" || result.status === "degraded") {
				healthy++;
			} else if (result.status === "unhealthy") {
				unhealthy++;
				unhealthyApps.push(describeUnhealthyApp(app, result));
			} else if (result.status === "blocked") {
				blocked++;
			}
		} catch (error) {
			const exception = safeExceptionTopology(error);
			errors.push(`App ${app.id}: ${exception.type}`);
			const reason =
				stage === "scan" ? scanFailureReason(classifyError(error)) : "internal";
			console.error(`[MCP Scan] App scan failed: ${reason} (${stage})`, {
				appId: app.id,
				reason,
				stage,
				exception,
			});
			try {
				await recordCatalogScanFailure(db, app.id, checkedAt, reason);
			} catch (writeError) {
				console.warn("[MCP Scan] Could not save scan failure", {
					appId: app.id,
					exception: safeExceptionTopology(writeError),
				});
			}
		} finally {
			if (options.liveToolsOnly) {
				toolSchemaRefreshes.push({
					catalogAppId: app.id,
					name: app.name,
					refreshed: toolsRefreshed,
					toolNames: [...changedToolNames].sort(),
				});
			}
		}
	});

	return {
		batchIndex,
		durationMs: Date.now() - startedAt,
		checked,
		healthy,
		unhealthy,
		blocked,
		errors,
		unhealthyApps,
		...(options.liveToolsOnly ? { toolSchemaRefreshes } : {}),
	};
}

class ToolSyncRejection extends Error {}

async function syncAutoSyncBaseApps(
	env: CloudflareEnv,
	db: DbClient,
	app: AppScanInfo,
	changedToolNames: Set<string>,
	firstPartyRelease?: FirstPartyRelease,
): Promise<void> {
	const mcpServerUrl = app.mcpEndpointNormalized || app.baseUrl;
	if (!mcpServerUrl) return;

	const baseApps: CatalogBaseAppRow[] = await listBaseAppsForCatalogApp(
		db,
		app.id,
	);

	let synced = 0;
	let rejected = 0;
	const changedApps: string[] = [];
	for (const baseApp of baseApps) {
		if (!catalogBaseAppAutoSyncEnabled(baseApp.metadata)) continue;
		const sync = await syncCatalogToolsToApp(db, {
			firstPartyRelease,
			catalogAppId: app.id,
			appId: baseApp.id,
			mcpServerUrl,
			dryRun: false,
			disableRemoved: true,
		});
		for (const result of sync.results ?? []) {
			if (result.schemaChanged) changedToolNames.add(result.toolName);
		}
		if (
			sync.results?.some((result) =>
				["created", "updated", "disabled"].includes(result.action),
			)
		)
			changedApps.push(baseApp.id);
		await ensurePendingToolReviewApprovals(db, {
			organizationId: baseApp.organizationId,
			appId: baseApp.id,
			appName: baseApp.name,
		});
		rejected += sync.errors.length;
		synced++;
	}

	// The gateway caches each installed app's tool list for minutes. Clear it
	// for changed installs so a released schema is listed at once.
	if (changedApps.length > 0) {
		await purgeMcpAggregateCache(env, "mcp scan base-app sync");
		for (const changedApp of await listMcpInventoryApps(db, changedApps))
			await publishMcpListChangedEvents(env, { apps: [changedApp] }, [
				"notifications/tools/list_changed",
			]).catch((error: unknown) =>
				console.warn("[MCP Scan] tools/list_changed publish failed", {
					exception: safeExceptionTopology(error),
				}),
			);
	}

	// Create reviews for valid changes before surfacing partial sync failures.
	if (rejected > 0) throw new ToolSyncRejection();

	if (synced > 0) {
		await resolveDriftReport(db, app.id);
		console.log(`[MCP Scan] Auto-synced ${synced} base app(s) for ${app.name}`);
	}
}
