import type { DbClient } from "@tedix/db/client";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import type { McpScanResult } from "@tedix/db/queries/catalog/health-metrics";
import type { AppScanInfo } from "./mcp-scan-types";

/**
 * Project a Tedix-owned catalog entry directly from the linked base app.
 */
export async function projectApp(
	app: AppScanInfo,
	db: DbClient,
): Promise<McpScanResult> {
	const startedAt = Date.now();
	const checkedAt = new Date().toISOString();
	console.log(
		`[MCP Scan] Projecting Tedix catalog app: ${app.name} (${app.toolSource})`,
	);

	const projection = await projectCatalogToolsFromBaseApp(db, app.id);
	const status =
		app.healthStatus === "healthy" || app.healthStatus === "degraded"
			? app.healthStatus
			: "requires_auth";

	return {
		status,
		totalTimeMs: Date.now() - startedAt,
		authState: status === "requires_auth" ? "required" : "none",
		serverName: projection.sourceAppSlug,
		toolCount: projection.activeTools,
		resourceCount: 0,
		promptCount: 0,
		resourceTemplateCount: 0,
		capabilities: { tools: { listChanged: true } },
		checkedAt,
	};
}
