/** Statement builders and catalog row grouping for app surface hydration. */

import { pgTextArray } from "../core-store/pg-sql";
import { and, asc, eq, getColumns, exists, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type {
	appCatalogMcpPrompts as schemaAppCatalogMcpPrompts,
	appCatalogMcpResources as schemaAppCatalogMcpResources,
	appCatalogMcpResourceTemplates as schemaAppCatalogMcpResourceTemplates,
} from "../schema/catalog-mcp";
import { appCatalog, apps, organizations } from "../schema-pg/tables/access";
import {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
} from "../schema-pg/tables/app-catalog";
import { appToolCspDomains, appTools } from "../schema-pg/tables/apps";
import { cmsSites } from "../schema-pg/tables/cms";
import { toolDefinitionIsLive } from "./tool-review-visibility";

import type { ToolSelectionOptions } from "./app-catalog-surface";

export type CatalogMcpSurface = {
	catalogMcp: {
		id: string;
		slug: string | null;
		mcpEndpointNormalized: string | null;
		baseUrl: string | null;
		scanConnectionId: string | null;
		scanConnectionHeader: string | null;
		scanConnectionTemplate: string | null;
		authTypes?: (typeof appCatalog.$inferSelect)["authTypes"];
	} | null;
	catalogResources: Array<typeof schemaAppCatalogMcpResources.$inferSelect>;
	catalogResourceTemplates: Array<
		typeof schemaAppCatalogMcpResourceTemplates.$inferSelect
	>;
	catalogPrompts: Array<typeof schemaAppCatalogMcpPrompts.$inferSelect>;
};

export function emptyCatalogMcpSurface(): CatalogMcpSurface {
	return {
		catalogMcp: null,
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [],
	};
}

/**
 * Four statements for the bound set of catalog ids, for `db.batch()`
 * composition: catalog rows, resources, resource templates and prompts.
 *
 * Ordering within a catalog app is unchanged: rows come back ordered by
 * (catalog id, natural key), and grouping by catalog id restricts that to the
 * same relative order a per-app query produced.
 */
export function buildCatalogMcpSurfaceStatements(
	db: DbClient,
	catalogAppIds: string[],
) {
	return [
		db
			.select({
				id: appCatalog.id,
				slug: appCatalog.slug,
				mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
				baseUrl: appCatalog.baseUrl,
				scanConnectionId: appCatalog.scanConnectionId,
				scanConnectionHeader: appCatalog.scanConnectionHeader,
				scanConnectionTemplate: appCatalog.scanConnectionTemplate,
				authTypes: appCatalog.authTypes,
			})
			.from(appCatalog)
			.where(
				sql`${appCatalog.id} = ANY(${pgTextArray(catalogAppIds)}::text[])`,
			),
		db
			.select()
			.from(appCatalogMcpResources)
			.where(
				and(
					sql`${appCatalogMcpResources.catalogAppId} = ANY(${pgTextArray(catalogAppIds)}::text[])`,
					isNull(appCatalogMcpResources.removedAt),
				),
			)
			.orderBy(
				asc(appCatalogMcpResources.catalogAppId),
				asc(appCatalogMcpResources.uri),
			),
		db
			.select()
			.from(appCatalogMcpResourceTemplates)
			.where(
				and(
					sql`${appCatalogMcpResourceTemplates.catalogAppId} = ANY(${pgTextArray(catalogAppIds)}::text[])`,
					isNull(appCatalogMcpResourceTemplates.removedAt),
				),
			)
			.orderBy(
				asc(appCatalogMcpResourceTemplates.catalogAppId),
				asc(appCatalogMcpResourceTemplates.name),
			),
		db
			.select()
			.from(appCatalogMcpPrompts)
			.where(
				and(
					sql`${appCatalogMcpPrompts.catalogAppId} = ANY(${pgTextArray(catalogAppIds)}::text[])`,
					isNull(appCatalogMcpPrompts.removedAt),
				),
			)
			.orderBy(
				asc(appCatalogMcpPrompts.catalogAppId),
				asc(appCatalogMcpPrompts.promptName),
			),
	] as const;
}

/**
 * The organization slug of each app, and the CMS site it authors, if any. The
 * site and its authoring app must belong to one organization.
 */
export function buildAppSiteStatement(db: DbClient, appIds: string[]) {
	return db
		.select({
			appId: sql<string>`${apps.id}`.as("site_app_id"),
			organizationSlug: sql<string>`${organizations.slug}`.as(
				"site_organization_slug",
			),
			siteSlug: sql<string | null>`${cmsSites.slug}`.as("site_slug"),
		})
		.from(apps)
		.innerJoin(organizations, eq(organizations.id, apps.organizationId))
		.leftJoin(
			cmsSites,
			and(
				eq(cmsSites.authoringAppId, apps.id),
				eq(cmsSites.organizationId, apps.organizationId),
			),
		)
		.where(sql`${apps.id} = ANY(${pgTextArray(appIds)}::text[])`);
}

export type CatalogMcpSurfaceRows = readonly [
	Array<NonNullable<CatalogMcpSurface["catalogMcp"]>>,
	CatalogMcpSurface["catalogResources"],
	CatalogMcpSurface["catalogResourceTemplates"],
	CatalogMcpSurface["catalogPrompts"],
];

/** Group the rows of {@link buildCatalogMcpSurfaceStatements} by catalog id. */
export function groupCatalogMcpSurfaces(
	catalogAppIds: string[],
	[
		catalogRows,
		catalogResources,
		catalogResourceTemplates,
		catalogPrompts,
	]: CatalogMcpSurfaceRows,
): Map<string, CatalogMcpSurface> {
	const out = new Map<string, CatalogMcpSurface>();
	for (const id of catalogAppIds) out.set(id, emptyCatalogMcpSurface());
	for (const row of catalogRows) {
		const surface = out.get(row.id);
		if (surface) surface.catalogMcp = row;
	}
	for (const row of catalogResources) {
		out.get(row.catalogAppId)?.catalogResources.push(row);
	}
	for (const row of catalogResourceTemplates) {
		out.get(row.catalogAppId)?.catalogResourceTemplates.push(row);
	}
	for (const row of catalogPrompts) {
		out.get(row.catalogAppId)?.catalogPrompts.push(row);
	}
	return out;
}

function buildToolSelectionConditions(
	db: DbClient,
	options?: ToolSelectionOptions,
) {
	const conditions = [eq(appTools.enabled, true), toolDefinitionIsLive()];
	const toolIds = options?.toolIds?.filter(Boolean) ?? [];
	const endpointPrefixes = options?.endpointPrefixes?.filter(Boolean) ?? [];

	if (toolIds.length > 0) {
		conditions.push(
			sql`${appTools.toolId} = ANY(${pgTextArray(toolIds)}::text[])`,
		);
	}

	if (endpointPrefixes.length > 0) {
		const endpoint = sql`${appTools.config} ->> 'endpoint'`;
		const prefixes = sql`jsonb_array_elements_text(${JSON.stringify(endpointPrefixes)}::text::jsonb) AS prefix(value)`;
		const nestedPattern = sql`replace(replace(replace(prefix.value, '!', '!!'), '%', '!%'), '_', '!_') || '/%'`;
		const nested = sql`translate(${endpoint}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${nestedPattern}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE '!'`;
		conditions.push(
			exists(
				db
					.select({ one: sql`1` })
					.from(prefixes)
					.where(or(sql`${endpoint} = prefix.value`, nested)),
			),
		);
	}

	return conditions;
}

/** Enabled, live tools of `appIds` matching one selection, in surface order. */
export function buildAppSurfaceToolsStatement(
	db: DbClient,
	appIds: string[],
	options: ToolSelectionOptions,
) {
	return db
		.select(
			options.projection === "contract"
				? {
						...getColumns(appTools),
						...(options.schemaChars === false
							? {}
							: {
									inputSchemaChars:
										sql<number>`length(regexp_replace(${appTools.inputSchema}::text, ${String.raw`("(?:[^"\\]|\\.)*")|\s+`}, ${String.raw`\1`}, 'g'))`
											.mapWith(Number)
											.as("input_schema_chars"),
								}),
						inputSchema: sql`'{"type":"object"}'::jsonb`
							.mapWith(appTools.inputSchema)
							.as("input_schema"),
						outputSchema: sql<null>`null`.as("output_schema"),
						outputTemplate: sql<null>`null`.as("output_template"),
						icons: sql<null>`null`.as("icons"),
						reviewDiff: sql<null>`null`.as("review_diff"),
					}
				: getColumns(appTools),
		)
		.from(appTools)
		.where(
			and(
				sql`${appTools.appId} = ANY(${pgTextArray(appIds)}::text[])`,
				...buildToolSelectionConditions(db, options),
			),
		)
		.orderBy(
			sql`${appTools.sortOrder} ASC NULLS FIRST`,
			sql`${appTools.createdAt} ASC NULLS FIRST`,
		);
}

/** CSP rows of every tool of `appIds`; tool count never adds a statement. */
export function buildAppSurfaceCspStatement(db: DbClient, appIds: string[]) {
	return db
		.select(getColumns(appToolCspDomains))
		.from(appToolCspDomains)
		.innerJoin(appTools, eq(appTools.id, appToolCspDomains.appToolId))
		.where(sql`${appTools.appId} = ANY(${pgTextArray(appIds)}::text[])`);
}
