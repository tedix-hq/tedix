import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { listInstalledMcpCatalogApps } from "@tedix/db/queries/catalog/catalog-health-apps";
import { processBatch } from "./mcp-scan-batches";

const MCP_REFRESH_BATCH_SIZE = 5;
// Keep the persisted sync summary bounded; per-app events carry the full list.
const MAX_SYNC_LOG_TOOL_NAMES = 500;

export async function refreshInstalledMcpSchemas(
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
