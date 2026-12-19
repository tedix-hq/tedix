import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jsonWrite } from "../../core-store/dialect";
import type { CatalogToolSource } from "../../schema/catalog";
import { batchNonEmpty } from "../../utils/batch";
import { toolDefinitionIsLive } from "../tool-review-visibility";
import { catalogTables } from "./catalog-tables";
import { catalogNow } from "./clock";
import { getCatalogAppById } from "./get-app";
import type { DbClient as Database } from "../../client";
import {
	inferExternalToolAnnotations,
	inferExternalToolOutputSchema,
} from "./tool-metadata";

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
	const { appCatalog, apps, appTools } = catalogTables(db);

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
			mcpMetadata: jsonWrite(
				db,
				jsonWrite(db, appCatalog.mcpMetadata, ["lastScannedAt"], now),
				["serverName"],
				baseApp.name,
			),
			healthData: {
				...catalogApp.healthData,
				lastCheckedAt: now,
				errorMessage: null,
			},
			lastSyncedAt: now,
			updatedAt: catalogNow(db),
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

/**
 * Sync MCP resources for a catalog app (from scan results)
 */
export async function syncCatalogMcpResources(
	db: Database,
	catalogAppId: string,
	resources: Array<{
		uri: string;
		name?: string;
		title?: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpResources } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpResources)
		.where(
			and(
				eq(appCatalogMcpResources.catalogAppId, catalogAppId),
				isNull(appCatalogMcpResources.removedAt),
			),
		);
	const existingUris = new Set(existing.map((r) => r.uri));
	const incomingUris = new Set(resources.map((r) => r.uri));

	const writes: BatchItem<"sqlite">[] = resources.map((res) =>
		db
			.insert(appCatalogMcpResources)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				uri: res.uri,
				name: res.name ?? null,
				title: res.title ?? null,
				description: res.description ?? null,
				mimeType: res.mimeType ?? null,
				icons: res.icons ?? null,
				annotations: res.annotations ?? null,
				meta: res._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpResources.catalogAppId,
					appCatalogMcpResources.uri,
				],
				set: {
					name: res.name ?? null,
					title: res.title ?? null,
					description: res.description ?? null,
					mimeType: res.mimeType ?? null,
					icons: res.icons ?? null,
					annotations: res.annotations ?? null,
					meta: res._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const res of resources) {
		if (!existingUris.has(res.uri)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingUris.has(ex.uri))
		.map((ex) =>
			db
				.update(appCatalogMcpResources)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpResources.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}

/**
 * Sync MCP resource templates for a catalog app (from scan results)
 */
export async function syncCatalogMcpResourceTemplates(
	db: Database,
	catalogAppId: string,
	templates: Array<{
		name: string;
		title?: string;
		uriTemplate: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpResourceTemplates } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpResourceTemplates)
		.where(
			and(
				eq(appCatalogMcpResourceTemplates.catalogAppId, catalogAppId),
				isNull(appCatalogMcpResourceTemplates.removedAt),
			),
		);
	const existingNames = new Set(existing.map((t) => t.name));
	const incomingNames = new Set(templates.map((t) => t.name));

	const writes: BatchItem<"sqlite">[] = templates.map((tpl) =>
		db
			.insert(appCatalogMcpResourceTemplates)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				name: tpl.name,
				title: tpl.title ?? null,
				uriTemplate: tpl.uriTemplate,
				description: tpl.description ?? null,
				mimeType: tpl.mimeType ?? null,
				icons: tpl.icons ?? null,
				annotations: tpl.annotations ?? null,
				meta: tpl._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpResourceTemplates.catalogAppId,
					appCatalogMcpResourceTemplates.name,
				],
				set: {
					title: tpl.title ?? null,
					uriTemplate: tpl.uriTemplate,
					description: tpl.description ?? null,
					mimeType: tpl.mimeType ?? null,
					icons: tpl.icons ?? null,
					annotations: tpl.annotations ?? null,
					meta: tpl._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const tpl of templates) {
		if (!existingNames.has(tpl.name)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingNames.has(ex.name))
		.map((ex) =>
			db
				.update(appCatalogMcpResourceTemplates)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpResourceTemplates.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}

/**
 * Sync MCP prompts for a catalog app (from scan results)
 */
export async function syncCatalogMcpPrompts(
	db: Database,
	catalogAppId: string,
	prompts: Array<{
		name: string;
		title?: string;
		description?: string;
		arguments?: Array<{
			name: string;
			description?: string;
			required?: boolean;
		}>;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: {
			audience?: string[];
			priority?: number;
			lastModified?: string;
		};
		_meta?: Record<string, JsonValue>;
	}>,
): Promise<{ added: number; updated: number; removed: number }> {
	const { appCatalogMcpPrompts } = catalogTables(db);
	const now = new Date().toISOString();
	let added = 0;
	let updated = 0;
	let removed = 0;

	const existing = await db
		.select()
		.from(appCatalogMcpPrompts)
		.where(
			and(
				eq(appCatalogMcpPrompts.catalogAppId, catalogAppId),
				isNull(appCatalogMcpPrompts.removedAt),
			),
		);
	const existingNames = new Set(existing.map((p) => p.promptName));
	const incomingNames = new Set(prompts.map((p) => p.name));

	const writes: BatchItem<"sqlite">[] = prompts.map((prompt) =>
		db
			.insert(appCatalogMcpPrompts)
			.values({
				id: crypto.randomUUID(),
				catalogAppId,
				promptName: prompt.name,
				title: prompt.title ?? null,
				description: prompt.description ?? null,
				arguments: prompt.arguments ?? null,
				icons: prompt.icons ?? null,
				annotations: prompt.annotations ?? null,
				meta: prompt._meta ?? null,
				detectedAt: now,
				lastSeenAt: now,
				removedAt: null,
			})
			.onConflictDoUpdate({
				target: [
					appCatalogMcpPrompts.catalogAppId,
					appCatalogMcpPrompts.promptName,
				],
				set: {
					title: prompt.title ?? null,
					description: prompt.description ?? null,
					arguments: prompt.arguments ?? null,
					icons: prompt.icons ?? null,
					annotations: prompt.annotations ?? null,
					meta: prompt._meta ?? null,
					lastSeenAt: now,
					removedAt: null,
				},
			}),
	);
	for (const prompt of prompts) {
		if (!existingNames.has(prompt.name)) added++;
		else updated++;
	}

	const removedWrites: BatchItem<"sqlite">[] = existing
		.filter((ex) => !incomingNames.has(ex.promptName))
		.map((ex) =>
			db
				.update(appCatalogMcpPrompts)
				.set({ removedAt: now })
				.where(eq(appCatalogMcpPrompts.id, ex.id)),
		);
	removed = removedWrites.length;

	const batch = [...writes, ...removedWrites];
	if (batch.length > 0) {
		await db.batch(batchNonEmpty(batch));
	}

	return { added, updated, removed };
}
