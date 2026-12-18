import { NonRetryableError } from "cloudflare:workflows";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { getCatalogStoreListingBySourceId } from "@tedix/db/queries/catalog/store-listings";
import { updateAppCatalogSyncLog } from "@tedix/db/queries/catalog/sync-logs";
import {
	bulkSyncCatalogAppsFromStore,
	type SyncCatalogAppInput,
} from "@tedix/db/queries/catalog/upsert-sync";
import type { Source } from "@tedix/db/schema/catalog";
import { isDurableObjectResetError } from "../lib/durable-object-reset";
import {
	mapCategory,
	mapConnectorType,
	mapDistributionChannel,
	mapDeveloperType,
	mapReviewStatus,
	mapAppStatus,
	mapAuthTypes,
	isChatGPTFormat,
	isClaudeFormat,
	isChatGPTAppsListFormat,
	isChatGPTActionsFormat,
	isClaudeServersFormat,
	transformClaudeEntry,
	transformChatGPTAppsListEntry,
	transformChatGPTActionsEntry,
	transformClaudeServerEntry,
	type RawConnector,
	type RawClaudeServerEntry,
} from "./catalog-sync-transform";

const BATCH_SIZE = 50;

export interface R2FileBatchResult {
	filename: string;
	source: Source;
	appsCount: number;
	workItemsCount: number;
	inserted: number;
	updated: number;
	failed: number;
	errors: string[];
	sourceAppIds: string[];
}

/** Detected source info from filename */
export interface DetectedSource {
	source: Source;
	filename: string;
	allowCreate?: boolean;
}

/**
 * Return stable offsets for a bounded file sync. A zero-record file still gets
 * one batch so the Workflow can persist an explicit empty-file result.
 */
export function planCatalogFileBatchOffsets(
	recordCount: number,
	batchSize: number,
): number[] {
	if (!Number.isSafeInteger(recordCount) || recordCount < 0) {
		throw new Error("recordCount must be a non-negative safe integer");
	}
	if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
		throw new Error("batchSize must be a positive safe integer");
	}

	const offsets: number[] = [];
	const boundedCount = Math.max(recordCount, 1);
	for (let offset = 0; offset < boundedCount; offset += batchSize) {
		offsets.push(offset);
	}
	return offsets;
}

/**
 * Cloudflare may replay an active Workflow after its backing Durable Object
 * resets — a code deploy, a storage timeout, or a lost connection to the
 * object. None of those is a terminal business failure, so classify on the
 * flags workerd attaches (`durableObjectReset`/`retryable`) rather than on any
 * one reset message: the storage-timeout reset carries a different message, and
 * every message is Cloudflare's to reword.
 */
export function isCatalogSyncDeployReset(error: unknown): boolean {
	return isDurableObjectResetError(error);
}

/**
 * Detect the active R2 source from its canonical filename.
 */
export function detectSourceFromFilename(
	filename: string,
): DetectedSource | null {
	const basename = filename.split("/").pop() || filename;

	// Claude Registry API files
	if (basename === "registry_servers.json") {
		return {
			source: "claude" as Source,
			filename,
			allowCreate: true,
		};
	}

	return null;
}

/**
 * List JSON files in R2 path
 */
export async function listR2Files(
	env: CloudflareEnv,
	r2Path: string,
): Promise<string[]> {
	const files: string[] = [];

	// Check if path is a single file or folder
	if (r2Path.endsWith(".json")) {
		// Single file
		const obj = await env.R2_BUCKET.head(r2Path);
		if (obj) {
			files.push(r2Path);
		}
	} else {
		// Folder - list all JSON files
		const prefix = r2Path.endsWith("/") ? r2Path : `${r2Path}/`;
		const listed = await env.R2_BUCKET.list({ prefix });

		for (const obj of listed.objects) {
			if (obj.key.endsWith(".json")) {
				files.push(obj.key);
			}
		}
	}

	return files;
}

/**
 * Process and sync one bounded slice of an R2 file. Re-reading the source in
 * each step is intentional: Workflow state receives only a compact summary,
 * while stable upserts keep retries idempotent.
 */
export async function processAndSyncFileBatch(
	env: CloudflareEnv,
	filePath: string,
	detectedSource: DetectedSource,
	batchOffset: number,
	batchSize: number,
): Promise<R2FileBatchResult> {
	const db = coreDb(env);
	const { source, filename } = detectedSource;
	const allowCreate = detectedSource.allowCreate ?? true;

	const data = await readR2Json(env, filePath);

	// Transform to apps
	const apps: SyncCatalogAppInput[] = [];
	const transformErrors: string[] = [];
	let workItemsCount = 0;

	if (source === "claude" && isClaudeFormat(data)) {
		workItemsCount = data.entries.length;
		for (const entry of data.entries) {
			try {
				const app = transformClaudeEntry(entry);
				apps.push(app);
			} catch (error) {
				transformErrors.push(`Transform failed for ${entry.id}: ${error}`);
			}
		}
	} else if (source === "claude" && isClaudeServersFormat(data)) {
		workItemsCount = data.servers.length;
		for (const entry of data.servers) {
			try {
				const app = transformClaudeServerEntry(entry);
				apps.push(app);
			} catch (error) {
				const name = entry.server?.name || entry.server?.title || "unknown";
				transformErrors.push(`Transform failed for ${name}: ${error}`);
			}
		}
	} else {
		throw new NonRetryableError(
			`Cannot process ${filename}: format doesn't match detected source ${source}`,
		);
	}

	console.log(
		`[App Catalog Sync] Transformed ${apps.length} apps from ${filename}`,
	);

	// Batch insert directly (don't return apps array)
	const batchApps = apps.slice(batchOffset, batchOffset + batchSize);
	const batches = splitIntoBatches(batchApps);
	let totalInserted = 0;
	let totalUpdated = 0;
	const syncErrors: string[] = [];

	for (const batch of batches) {
		try {
			const result = await bulkSyncCatalogAppsFromStore(db, batch, {
				allowCreate,
				assetBaseUrl: env.ASSETS_URL,
			});
			totalInserted += result.inserted;
			totalUpdated += result.updated;
			syncErrors.push(...result.errors);
		} catch (error) {
			syncErrors.push(`Batch sync failed: ${error}`);
		}
	}

	// Pre-populate tools from Claude Registry toolNames
	if (source === "claude" && isClaudeServersFormat(data)) {
		const toolsResult = await prePopulateToolsFromClaudeRegistry(
			env,
			data.servers.slice(batchOffset, batchOffset + batchSize),
		);
		if (toolsResult.errors.length > 0) {
			syncErrors.push(...toolsResult.errors);
		}
	}

	// Return only summary, not the apps array
	return {
		filename,
		source,
		appsCount: apps.length,
		workItemsCount: Math.max(workItemsCount, apps.length),
		inserted: totalInserted,
		updated: totalUpdated,
		failed:
			(batchOffset === 0 ? transformErrors.length : 0) + syncErrors.length,
		errors: [
			...(batchOffset === 0 ? transformErrors : []),
			...syncErrors,
		].slice(0, 10),
		sourceAppIds: batchOffset === 0 ? apps.map((app) => app.sourceAppId) : [],
	};
}

export async function processAndCheckpointR2FileBatch(
	env: CloudflareEnv,
	db: DbClient,
	syncLogId: string,
	filePath: string,
	detectedSource: DetectedSource,
	batchOffset: number,
	batchSize: number,
	prior: {
		appsDiscovered: number;
		appsUpdated: number;
		appsFailed: number;
	},
): Promise<R2FileBatchResult> {
	const result = await processAndSyncFileBatch(
		env,
		filePath,
		detectedSource,
		batchOffset,
		batchSize,
	);
	const processedOffset = Math.min(
		batchOffset + batchSize,
		result.workItemsCount,
	);

	await updateAppCatalogSyncLog(db, syncLogId, {
		status: "running",
		completedAt: null,
		error: null,
		appsDiscovered:
			batchOffset === 0
				? prior.appsDiscovered + result.appsCount
				: prior.appsDiscovered,
		appsUpdated: prior.appsUpdated + result.inserted + result.updated,
		appsFailed: prior.appsFailed + result.failed,
		details: {
			status: "running",
			mode: "r2",
			source: result.source,
			filePath,
			total: result.workItemsCount,
			offset: processedOffset,
			batchSize,
		},
	});

	return result;
}

export async function readR2Json(
	env: CloudflareEnv,
	filePath: string,
): Promise<Record<string, unknown>> {
	const data = await readR2JsonValue(env, filePath);
	if (!isRecord(data)) {
		throw new NonRetryableError(`Expected a JSON object in R2: ${filePath}`);
	}
	return data;
}

export async function readR2JsonValue(
	env: CloudflareEnv,
	filePath: string,
): Promise<unknown> {
	const obj = await env.R2_BUCKET.get(filePath);
	if (!obj) {
		throw new NonRetryableError(`File not found in R2: ${filePath}`);
	}
	const text = await obj.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new NonRetryableError(`Invalid JSON in R2: ${filePath}`);
	}
}

/**
 * Process and sync uploaded data in one step
 * Returns summary only (no large arrays) to avoid workflow state size limits
 */
export async function processAndSyncUploadData(
	env: CloudflareEnv,
	data: Record<string, unknown>,
): Promise<{
	source: Source;
	appsCount: number;
	inserted: number;
	updated: number;
	failed: number;
	errors: string[];
	sourceAppIds: string[];
}> {
	const db = coreDb(env);
	let source: Source;
	const apps: SyncCatalogAppInput[] = [];
	const transformErrors: string[] = [];

	// Detect format and transform
	if (isChatGPTFormat(data)) {
		source = "chatgpt" as Source;
		for (const connector of data.connectors) {
			try {
				const app = transformConnector(connector);
				apps.push(app);
			} catch (error) {
				transformErrors.push(
					`Transform failed for ${connector.name}: ${error}`,
				);
			}
		}
	} else if (isChatGPTAppsListFormat(data)) {
		source = "chatgpt" as Source;
		for (const entry of data.apps) {
			try {
				const app = transformChatGPTAppsListEntry(entry);
				apps.push(app);
			} catch (error) {
				transformErrors.push(`Transform failed for ${entry.id}: ${error}`);
			}
		}
	} else if (isChatGPTActionsFormat(data)) {
		source = "chatgpt" as Source;
		for (const entry of data.links) {
			try {
				const app = transformChatGPTActionsEntry(entry);
				apps.push(app);
			} catch (error) {
				transformErrors.push(
					`Transform failed for ${entry.connector_id}: ${error}`,
				);
			}
		}
	} else if (isClaudeFormat(data)) {
		source = "claude" as Source;
		for (const entry of data.entries) {
			try {
				const app = transformClaudeEntry(entry);
				apps.push(app);
			} catch (error) {
				transformErrors.push(`Transform failed for ${entry.id}: ${error}`);
			}
		}
	} else if (isClaudeServersFormat(data)) {
		source = "claude" as Source;
		for (const entry of data.servers) {
			try {
				const app = transformClaudeServerEntry(entry);
				apps.push(app);
			} catch (error) {
				const name = entry.server?.name || entry.server?.title || "unknown";
				transformErrors.push(`Transform failed for ${name}: ${error}`);
			}
		}
	} else {
		throw new NonRetryableError(
			"Unknown data format. Expected { connectors: [...] } or { entries: [...] } or { servers: [...] }",
		);
	}

	console.log(`[App Catalog Sync] Transformed ${apps.length} apps from upload`);

	// Batch insert directly
	const batches = splitIntoBatches(apps);
	let totalInserted = 0;
	let totalUpdated = 0;
	const syncErrors: string[] = [];

	for (const batch of batches) {
		try {
			const result = await bulkSyncCatalogAppsFromStore(db, batch, {
				assetBaseUrl: env.ASSETS_URL,
			});
			totalInserted += result.inserted;
			totalUpdated += result.updated;
			syncErrors.push(...result.errors);
		} catch (error) {
			syncErrors.push(`Batch sync failed: ${error}`);
		}
	}

	return {
		source,
		appsCount: apps.length,
		inserted: totalInserted,
		updated: totalUpdated,
		failed: transformErrors.length + syncErrors.length,
		errors: [...transformErrors, ...syncErrors].slice(0, 10),
		sourceAppIds: apps.map((a) => a.sourceAppId),
	};
}

/**
 * Transform a single ChatGPT connector to common format
 * Note: rawData is omitted to avoid D1 SQLITE_TOOBIG errors
 */
export function transformConnector(
	connector: RawConnector,
): SyncCatalogAppInput {
	const labels = connector.labels || {};

	return {
		source: "chatgpt" as Source,
		sourceAppId: connector.id,
		sourceCreatedAt: connector.created_at ?? null,
		name: connector.name,
		description: connector.description,
		modelDescription: connector.model_description,
		baseUrl: connector.base_url,
		connectorType: mapConnectorType(connector.connector_type),
		distributionChannel: mapDistributionChannel(connector.distribution_channel),
		developerType: mapDeveloperType(connector.developer_type),
		status: mapAppStatus(connector.status),
		category: mapCategory(connector.branding?.category || null),
		developer:
			connector.branding?.developer ||
			connector.app_metadata?.developer ||
			null,
		website: connector.branding?.website,
		privacyPolicy: connector.branding?.privacy_policy,
		termsOfService: connector.branding?.terms_of_service,
		logoUrl: connector.logo_url,
		logoUrlDark: connector.logo_url_dark,
		service: connector.service,
		version: connector.app_metadata?.version || null,
		versionId: connector.app_metadata?.version_id || null,
		versionNotes: connector.app_metadata?.version_notes || null,
		seoDescription: connector.app_metadata?.seo_description || null,
		screenshots: connector.app_metadata?.screenshots || null,
		categories: connector.app_metadata?.categories || null,
		subCategories: connector.app_metadata?.sub_categories || null,
		hasWrites: labels.writes === "true" || labels.consequential === "true",
		hasInteractive: labels.interactive === "true",
		hasFileSearch:
			labels.file_search === "true" || labels.retrievable === "true",
		hasDeepResearch: labels.deep_research === "true",
		hasSync: labels.sync === "true",
		authTypes: mapAuthTypes(connector.supported_auth),
		authRequired:
			(connector.supported_auth?.length ?? 0) > 0 &&
			!connector.supported_auth?.some((a) => a.type === "NONE"),
		reviewStatus: mapReviewStatus(
			connector.app_metadata?.review?.status || null,
		),
		supportsFullActions: connector.supports_full_actions,
		scores: {
			implementsRetrievable:
				connector.conformance?.implements_retrievable ?? null,
			retrievableReason:
				connector.conformance?.reason_if_not_retrievable ?? null,
		},
		safetyStatus: connector.policy_info?.safety_status ?? null,
		isDiscoverable: connector.branding?.is_discoverable_app ?? true,
		keywordsForDiscovery: connector.keywords_for_discovery ?? null,
		keywordsForTriggering: connector.keywords_for_triggering ?? null,
		systemHints: {
			tierLevel: connector.tier_level ?? null,
		},
		// Generate ChatGPT store URL: https://chatgpt.com/apps/{slug}/{connectorId}
		storeUrl: connector.id
			? `https://chatgpt.com/apps/${encodeURIComponent(
					(connector.name || "app")
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, "-")
						.replace(/^-|-$/g, ""),
				)}/${connector.id}`
			: null,
		// Omit rawData to avoid D1 size limits
		rawData: null,
	};
}

/**
 * Pre-populate MCP tools from Claude Registry toolNames
 */
export async function prePopulateToolsFromClaudeRegistry(
	env: CloudflareEnv,
	servers: RawClaudeServerEntry[],
): Promise<{ toolsSynced: number; errors: string[] }> {
	const db = coreDb(env);
	let toolsSynced = 0;
	const errors: string[] = [];

	for (const entry of servers) {
		const registry = entry._meta?.["com.anthropic.api/mcp-registry"];
		if (!registry?.toolNames || registry.toolNames.length === 0) continue;

		const sourceAppId =
			registry.uuid || entry.server?.name || registry.url || "unknown";

		try {
			const listing = await getCatalogStoreListingBySourceId(
				db,
				"claude",
				sourceAppId,
			);

			if (!listing) continue;

			const tools = registry.toolNames.map((name) => ({
				name,
				description: undefined,
			}));

			const result = await syncCatalogMcpTools(
				db,
				listing.catalogAppId,
				tools,
				{ mode: "partial" },
			);
			toolsSynced += result.added + result.updated;
		} catch (error) {
			const name = registry.displayName || entry.server?.name || "unknown";
			errors.push(`Claude tools pre-pop failed for ${name}: ${error}`);
		}
	}

	return { toolsSynced, errors };
}

// ==========================================================================
// Batch Processing
// ==========================================================================

/**
 * Split apps into batches for D1 compatibility
 */
export function splitIntoBatches(
	apps: SyncCatalogAppInput[],
	batchSize = BATCH_SIZE,
): SyncCatalogAppInput[][] {
	const batches: SyncCatalogAppInput[][] = [];
	for (let i = 0; i < apps.length; i += batchSize) {
		batches.push(apps.slice(i, i + batchSize));
	}
	return batches;
}
