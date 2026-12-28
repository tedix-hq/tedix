import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import type { CatalogToolSource } from "../../schema/catalog";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import { appTools } from "../../schema-pg/tables/apps";
import { toolDefinitionIsLive } from "../tool-review-visibility";
import {
	syncCatalogMcpPrompts as syncPrompts,
	syncCatalogMcpResources as syncResources,
	syncCatalogMcpResourceTemplates as syncResourceTemplates,
} from "./catalog-resource-prompt-sync";
import { catalogNow } from "./clock";
import { getCatalogAppById } from "./get-app";
import {
	inferExternalToolAnnotations,
	inferExternalToolOutputSchema,
} from "./tool-metadata";

// Keep the established package entry point for existing callers.
export function syncCatalogMcpPrompts(...args: Parameters<typeof syncPrompts>) {
	return syncPrompts(...args);
}

export function syncCatalogMcpResources(
	...args: Parameters<typeof syncResources>
) {
	return syncResources(...args);
}

export function syncCatalogMcpResourceTemplates(
	...args: Parameters<typeof syncResourceTemplates>
) {
	return syncResourceTemplates(...args);
}

export interface ProjectCatalogToolsFromBaseAppResult {
	catalogAppId: string;
	catalogAppName: string;
	sourceAppId: string;
	sourceAppSlug: string;
	toolSource: CatalogToolSource;
	activeTools: number;
	added: number;
	updated: number;
	removed: number;
	summary: string;
}

/**
 * Project a Tedix-owned catalog entry from its linked platform base app.
 *
 * This is the canonical snapshot path for Tedix-built MCP catalog apps. We do
 * not call the public `*.mcp.tedix.dev` endpoint from the scanner, because that
 * endpoint is an authenticated runtime surface and its vendor API key is not a
 * Tedix MCP OAuth credential. The catalog snapshot is a projection of the base
 * app's D1 `app_tools` rows.
 */
export async function projectCatalogToolsFromBaseApp(
	db: Database,
	catalogAppId: string,
): Promise<ProjectCatalogToolsFromBaseAppResult> {
	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp) {
		throw new Error(`Catalog app not found: ${catalogAppId}`);
	}
	const baseApps = await db
		.select()
		.from(apps)
		.where(and(eq(apps.catalogAppId, catalogAppId), isNull(apps.sourceAppId)))
		.orderBy(
			sql`CASE WHEN ${apps.slug} = ${catalogApp.slug} THEN 0 ELSE 1 END`,
			asc(apps.createdAt),
		)
		.limit(1);
	const baseApp = baseApps[0];
	if (!baseApp) {
		throw new Error(
			`Catalog app "${catalogApp.name}" (${catalogAppId}) has tool_source=${catalogApp.toolSource} but no linked base app`,
		);
	}

	const sourceTools = await db
		.select()
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, baseApp.id),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
				sql`coalesce(${appTools.visibility}, 'public') != 'disabled'`,
			),
		)
		.orderBy(asc(appTools.sortOrder), asc(appTools.toolId));

	const result = await syncCatalogMcpTools(
		db,
		catalogAppId,
		sourceTools.map((tool) => ({
			name: tool.toolId,
			title: tool.title,
			description: tool.description ?? undefined,
			inputSchema: tool.inputSchema,
			outputSchema:
				tool.outputSchema ??
				inferExternalToolOutputSchema(tool.config) ??
				undefined,
			icons: tool.icons ?? undefined,
			annotations:
				tool.annotations ??
				inferExternalToolAnnotations(tool.config) ??
				undefined,
			execution: tool.executionTaskSupport
				? { taskSupport: tool.executionTaskSupport }
				: undefined,
			_meta: tool.meta ?? undefined,
			schemaDialect: tool.schemaDialect,
			schemaSource: tool.schemaSource,
			schemaSourceRef: tool.schemaSourceRef,
			schemaSourceHash: tool.schemaSourceHash,
			schemaSyncedAt: tool.schemaSyncedAt,
		})),
	);

	const now = new Date().toISOString();
	await db
		.update(appCatalog)
		.set({
			mcpToolCount: sourceTools.length,
			mcpMetadata: sql`jsonb_set(jsonb_set(coalesce(${appCatalog.mcpMetadata}, '{}'::jsonb), '{lastScannedAt}', ${JSON.stringify(now)}::text::jsonb, true), '{serverName}', ${JSON.stringify(baseApp.name)}::text::jsonb, true)`,
			healthData: {
				...catalogApp.healthData,
				lastCheckedAt: now,
				errorMessage: null,
			},
			lastSyncedAt: now,
			updatedAt: catalogNow(),
		})
		.where(eq(appCatalog.id, catalogAppId));

	const summary = `Projected ${sourceTools.length} tools from base app ${baseApp.slug}: ${result.added} added, ${result.updated} updated, ${result.removed} removed`;

	return {
		catalogAppId,
		catalogAppName: catalogApp.name,
		sourceAppId: baseApp.id,
		sourceAppSlug: baseApp.slug,
		toolSource: catalogApp.toolSource,
		activeTools: sourceTools.length,
		added: result.added,
		updated: result.updated,
		removed: result.removed,
		summary,
	};
}
