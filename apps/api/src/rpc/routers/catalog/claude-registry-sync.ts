import { guardedFetch } from "@tedix/ssrf-guard";
import { loadCatalogMaintenancePolicy } from "../../../lib/catalog-sync-source";
import {
	createAppCatalogSyncLog,
	updateAppCatalogSyncLog,
} from "@tedix/db/queries/catalog/sync-logs";

// =============================================================================
// CLAUDE REGISTRY SYNC
// =============================================================================

/**
 * Fetch all servers from Claude MCP Registry with pagination.
 * The API uses `.metadata.nextCursor` for pagination (max 100 per page).
 */
export async function fetchClaudeRegistry(endpoint: string): Promise<{
	servers: unknown[];
	error?: string;
}> {
	const allServers: unknown[] = [];
	let cursor: string | undefined;
	const maxPages = 10; // safety limit

	for (let page = 0; page < maxPages; page++) {
		const url = new URL(endpoint);
		if (cursor) url.searchParams.set("cursor", cursor);
		const response = await guardedFetch(
			url,
			{ signal: AbortSignal.timeout(30_000) },
			{ maxRedirects: 0 },
		);
		if (!response.ok) {
			return {
				servers: allServers,
				error: `Claude Registry API returned ${response.status} on page ${page + 1}`,
			};
		}
		const data = (await response.json()) as {
			servers: unknown[];
			metadata?: {
				nextCursor?: string;
				count?: number;
			};
		};
		if (data.servers) {
			allServers.push(...data.servers);
		}
		cursor = data.metadata?.nextCursor ?? undefined;
		if (!cursor) break;
	}
	return {
		servers: allServers,
	};
}

/**
 * Shared Claude MCP Registry sync logic.
 * Fetches Claude's public registry, saves to R2, and triggers a sync workflow.
 * Used by both `syncClaudeRegistry` and `triggerSync` (with source="claude").
 */
export async function runClaudeRegistrySync(
	db: Parameters<typeof createAppCatalogSyncLog>[0],
	env: CloudflareEnv,
): Promise<{
	success: boolean;
	serverCount: number;
	syncLogId?: string;
	workflowInstanceId?: string;
	message: string;
}> {
	const policy = await loadCatalogMaintenancePolicy(db);
	const source = policy.sources.find(
		(entry) => entry.adapter === "claude-registry",
	);
	if (!source)
		return {
			success: false,
			serverCount: 0,
			message: "Registry source is not enabled by the published catalog policy",
		};
	// Source endpoints come only from the published system policy.
	const { servers, error } = await fetchClaudeRegistry(source.endpoint);
	if (error && servers.length === 0) {
		return {
			success: false,
			serverCount: 0,
			message: error,
		};
	}
	const registryData = {
		servers,
	};
	const serverCount = servers.length;
	if (serverCount === 0) {
		return {
			success: false,
			serverCount: 0,
			message: "Claude Registry returned 0 servers",
		};
	}

	// 2. Save to R2
	const r2Key = `${source.r2Prefix}/registry_servers.json`;
	await env.R2_BUCKET.put(r2Key, JSON.stringify(registryData), {
		httpMetadata: {
			contentType: "application/json",
		},
		customMetadata: {
			source: "claude-registry-api",
			capturedAt: new Date().toISOString(),
			serverCount: String(serverCount),
		},
	});

	// 3. Trigger sync workflow
	const syncLog = await createAppCatalogSyncLog(db, {
		syncType: "r2",
		source: "claude" as const,
		startedAt: new Date().toISOString(),
		status: "running",
		details: {
			r2Path: `${source.r2Prefix}/`,
			trigger: "sync-claude-registry",
			serverCount,
		},
	});
	try {
		const workflow = env.CATALOG_SYNC_WORKFLOW;
		if (!workflow) {
			return {
				success: true,
				serverCount,
				syncLogId: syncLog.id,
				message: `Saved ${serverCount} servers to R2 but workflow binding not available`,
			};
		}
		const instance = await workflow.create({
			params: {
				syncType: "r2" as const,
				r2Path: `${source.r2Prefix}/`,
				syncLogId: syncLog.id,
			},
		});
		return {
			success: true,
			serverCount,
			syncLogId: syncLog.id,
			workflowInstanceId: instance.id,
			message: `Fetched ${serverCount} servers from Claude Registry, sync workflow started`,
		};
	} catch (error) {
		await updateAppCatalogSyncLog(db, syncLog.id, {
			status: "failed",
			completedAt: new Date().toISOString(),
			error:
				error instanceof Error ? error.message : "Failed to start workflow",
		});
		return {
			success: false,
			serverCount,
			syncLogId: syncLog.id,
			message: `Saved to R2 but workflow failed: ${error instanceof Error ? error.message : "Unknown error"}`,
		};
	}
}
