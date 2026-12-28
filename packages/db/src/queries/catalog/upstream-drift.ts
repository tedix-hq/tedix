import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { batchNonEmpty } from "../../utils/batch";
import { appCatalog } from "../../schema-pg/tables/access";
import {
	appCatalogMcpTools,
	upstreamDriftReports,
} from "../../schema-pg/tables/app-catalog";
import { getCatalogAppById } from "./get-app";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
} from "./mcp-tool-source";
import type { DbClient as Database } from "../../client";
import { shouldProjectCatalogToolsFromBaseApp } from "./tool-source-policy";
import type { ToolDriftReportItem } from "./drift-reports";
import { diffUpstreamTools, type UpstreamTool } from "./upstream-drift-diff";

function withLastScannedAt(at: string): SQL {
	return sql`jsonb_set(coalesce(${appCatalog.mcpMetadata}, '{}'::jsonb), '{lastScannedAt}', ${JSON.stringify(at)}::text::jsonb, true)`;
}

export type ListCatalogUpstreamTools = (
	url: string,
) => Promise<
	| { kind: "listed"; tools: UpstreamTool[] }
	| { kind: "requires_auth" }
	| { kind: "http_error"; status: number }
	| { kind: "mcp_error" }
>;

/**
 * Compare the caller's complete upstream tool list with the catalog snapshot.
 * Skip snapshot updates on failure and record when the upstream requires auth.
 */
export async function checkUpstreamDrift(
	db: Database,
	catalogAppId: string,
	listUpstreamTools: ListCatalogUpstreamTools,
): Promise<{
	addedTools: number;
	removedTools: number;
	changedTools: number;
	drifts: ToolDriftReportItem[];
}> {
	const empty = { addedTools: 0, removedTools: 0, changedTools: 0, drifts: [] };

	// 1. Fetch the catalog app
	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp) {
		console.warn(`[checkUpstreamDrift] Catalog app not found: ${catalogAppId}`);
		return empty;
	}

	if (shouldProjectCatalogToolsFromBaseApp(catalogApp)) {
		const projection = await projectCatalogToolsFromBaseApp(db, catalogAppId);
		console.log(`[checkUpstreamDrift] ${projection.summary}`);
		return empty;
	}

	const upstreamUrl = catalogApp.mcpEndpointNormalized || catalogApp.baseUrl;
	if (!upstreamUrl) {
		console.warn(
			`[checkUpstreamDrift] No MCP endpoint for catalog app: ${catalogAppId}`,
		);
		return empty;
	}

	let result: Awaited<ReturnType<ListCatalogUpstreamTools>>;
	try {
		result = await listUpstreamTools(upstreamUrl);
	} catch (err) {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: connection failed:`,
			err,
		);
		return empty;
	}

	if (result.kind === "requires_auth") {
		await db
			.update(appCatalog)
			.set({
				healthStatus: "requires_auth",
				mcpMetadata: withLastScannedAt(new Date().toISOString()),
			})
			.where(eq(appCatalog.id, catalogAppId));
		console.log(
			`[checkUpstreamDrift] ${catalogApp.name}: requires auth, skipping`,
		);
		return empty;
	}

	if (result.kind === "http_error") {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: upstream returned ${result.status}, skipping`,
		);
		return empty;
	}

	if (result.kind === "mcp_error") {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: MCP error response, skipping`,
		);
		return empty;
	}

	const liveTools = result.tools;
	const snapshot = await getCatalogMcpTools(db, catalogAppId, {
		includeRemoved: true,
	});
	if (
		liveTools.length === 0 &&
		snapshot.some((tool) => tool.removedAt === null)
	) {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: upstream listed no tools despite an active snapshot, skipping`,
		);
		return empty;
	}

	const now = new Date().toISOString();
	const { live, removed, diff } = diffUpstreamTools(liveTools, snapshot);
	const writes: BatchItem<"sqlite">[] = [];

	for (const { tool, previous } of live) {
		const { toolName, description, inputSchema, outputSchema, metadata } = tool;
		const schemaSourceHash = await catalogMcpToolSourceHash({
			toolName,
			description: description ?? null,
			inputSchema,
			outputSchema,
			...metadata,
		});
		const fields = {
			description: description ?? previous?.description ?? null,
			inputSchema,
			outputSchema,
			...metadata,
			schemaDialect: "json-schema-2020-12" as const,
			schemaSource: "mcp" as const,
			schemaSourceRef: catalogMcpToolSourceRef(catalogAppId, toolName),
			schemaSourceHash,
			schemaSyncedAt: now,
			lastSeenAt: now,
		};
		writes.push(
			db
				.insert(appCatalogMcpTools)
				.values({
					id: previous?.id ?? crypto.randomUUID(),
					catalogAppId,
					toolName,
					...fields,
					detectedAt: previous ? previous.detectedAt : now,
				})
				.onConflictDoUpdate({
					target: [
						appCatalogMcpTools.catalogAppId,
						appCatalogMcpTools.toolName,
					],
					set: {
						...fields,
						removedAt: null,
					},
				}),
		);
	}

	for (const tool of removed) {
		writes.push(
			db
				.update(appCatalogMcpTools)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpTools.id, tool.id)),
		);
	}

	// Update catalog app lastScannedAt
	writes.push(
		db
			.update(appCatalog)
			.set({
				mcpMetadata: withLastScannedAt(now),
			})
			.where(eq(appCatalog.id, catalogAppId)),
	);

	if (diff.drifts.length === 0) {
		writes.push(
			db
				.update(upstreamDriftReports)
				.set({ resolvedAt: now })
				.where(
					and(
						eq(upstreamDriftReports.catalogAppId, catalogAppId),
						isNull(upstreamDriftReports.resolvedAt),
					),
				),
		);
	}

	if (writes.length > 0) {
		await db.batch(batchNonEmpty(writes));
	}

	return diff;
}
