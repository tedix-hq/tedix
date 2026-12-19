/** Hydrated app surfaces: tools, CSP domains and shared catalog MCP rows. */

import { anyIds, coreStore, jsonRead } from "../core-store/dialect";
import { batchNonEmpty } from "../utils/batch";
import { coreTable } from "../core-store/client";
import { and, asc, eq, getColumns, exists, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { AppMetadata } from "../schema/apps";
import { apps as schemaApps } from "../schema/apps";
import { appCatalog as schemaAppCatalog } from "../schema/catalog";
import {
	appCatalogMcpPrompts as schemaAppCatalogMcpPrompts,
	appCatalogMcpResources as schemaAppCatalogMcpResources,
	appCatalogMcpResourceTemplates as schemaAppCatalogMcpResourceTemplates,
} from "../schema/catalog-mcp";
import { appToolCspDomains as schemaAppToolCspDomains } from "../schema/configuration";
import { appTools as schemaAppTools } from "../schema/tools";
import { toolDefinitionIsLive } from "./tool-review-visibility";
import { filterAppConnectionResourceToolsForApps } from "./app-connection-resource-access";

export type ToolSelectionOptions = {
	endpointPrefixes?: string[];
	toolIds?: string[];
	projection?: "definition" | "contract";
	/**
	 * Set false when the caller never reads `inputSchemaChars` (metadata-only
	 * listings): the contract projection then omits the per-row `input_schema`
	 * size expression — `length(regexp_replace(...))` on Postgres — instead of
	 * evaluating it for every returned row. Definition rows already carry the
	 * real schema and never compute it. Internal callers only; the RPC input
	 * schemas do not expose this flag.
	 */
	schemaChars?: boolean;
	/**
	 * Set false for an app-only surface: no tool statement is issued at all
	 * and `tools` comes back empty. For callers that need the resolved app
	 * (ownership, metadata) but discard its tool list.
	 */
	includeTools?: boolean;
};

type CatalogMcpSurface = {
	catalogMcp: {
		id: string;
		slug: string | null;
		mcpEndpointNormalized: string | null;
		baseUrl: string | null;
		scanConnectionId: string | null;
		scanConnectionHeader: string | null;
		scanConnectionTemplate: string | null;
	} | null;
	catalogResources: Array<typeof schemaAppCatalogMcpResources.$inferSelect>;
	catalogResourceTemplates: Array<
		typeof schemaAppCatalogMcpResourceTemplates.$inferSelect
	>;
	catalogPrompts: Array<typeof schemaAppCatalogMcpPrompts.$inferSelect>;
};

function sharedCatalogEndpointId(app: AppRow) {
	const metadata = app.metadata as AppMetadata | null;
	const config = metadata?.mcpConfig;
	return config?.tenantMcpEndpointRequired || config?.tenantMcpBinding
		? null
		: app.catalogAppId;
}

function emptyCatalogMcpSurface(): CatalogMcpSurface {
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
function buildCatalogMcpSurfaceStatements(
	db: DbClient,
	catalogAppIds: string[],
) {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const appCatalogMcpPrompts = coreTable(db, schemaAppCatalogMcpPrompts);
	const appCatalogMcpResources = coreTable(db, schemaAppCatalogMcpResources);
	const appCatalogMcpResourceTemplates = coreTable(
		db,
		schemaAppCatalogMcpResourceTemplates,
	);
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
			})
			.from(appCatalog)
			.where(anyIds(db, appCatalog.id, catalogAppIds)),
		db
			.select()
			.from(appCatalogMcpResources)
			.where(
				and(
					anyIds(db, appCatalogMcpResources.catalogAppId, catalogAppIds),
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
					anyIds(
						db,
						appCatalogMcpResourceTemplates.catalogAppId,
						catalogAppIds,
					),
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
					anyIds(db, appCatalogMcpPrompts.catalogAppId, catalogAppIds),
					isNull(appCatalogMcpPrompts.removedAt),
				),
			)
			.orderBy(
				asc(appCatalogMcpPrompts.catalogAppId),
				asc(appCatalogMcpPrompts.promptName),
			),
	] as const;
}

type CatalogMcpSurfaceRows = {
	[K in keyof ReturnType<typeof buildCatalogMcpSurfaceStatements>]: Awaited<
		ReturnType<typeof buildCatalogMcpSurfaceStatements>[K]
	>;
};

/** Group the rows of {@link buildCatalogMcpSurfaceStatements} by catalog id. */
function groupCatalogMcpSurfaces(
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
	const appTools = coreTable(db, schemaAppTools);
	const conditions = [eq(appTools.enabled, true), toolDefinitionIsLive()];
	const toolIds = options?.toolIds?.filter(Boolean) ?? [];
	const endpointPrefixes = options?.endpointPrefixes?.filter(Boolean) ?? [];

	if (toolIds.length > 0) {
		conditions.push(anyIds(db, appTools.toolId, toolIds));
	}

	if (endpointPrefixes.length > 0) {
		const endpoint = jsonRead(db, appTools.config, ["endpoint"]);
		const prefixes =
			coreStore(db) === "postgres"
				? sql`jsonb_array_elements_text(${JSON.stringify(endpointPrefixes)}::text::jsonb) AS prefix(value)`
				: sql`json_each(${JSON.stringify(endpointPrefixes)}) AS prefix`;
		const nestedPattern = sql`replace(replace(replace(prefix.value, '!', '!!'), '%', '!%'), '_', '!_') || '/%'`;
		const nested =
			coreStore(db) === "postgres"
				? sql`translate(${endpoint}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${nestedPattern}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE '!'`
				: sql`${endpoint} LIKE ${nestedPattern} ESCAPE '!'`;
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

function compareAppToolOrder(
	a: typeof schemaAppTools.$inferSelect,
	b: typeof schemaAppTools.$inferSelect,
): number {
	const sortA = a.sortOrder ?? Number.NEGATIVE_INFINITY;
	const sortB = b.sortOrder ?? Number.NEGATIVE_INFINITY;
	if (sortA !== sortB) return sortA - sortB;
	return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
}

type AppRow = typeof schemaApps.$inferSelect;
type AppSurfaceToolRow = typeof schemaAppTools.$inferSelect & {
	inputSchemaChars?: number;
};
type AppToolCspRow = typeof schemaAppToolCspDomains.$inferSelect;
type AppSurfaceTool = AppSurfaceToolRow & {
	toolCspDomains: Array<{
		toolId: string;
		domainType: AppToolCspRow["domainType"];
		domainUrl: AppToolCspRow["domainUrl"];
		active: boolean;
	}>;
};
export type LoadedAppSurface = {
	app: AppRow;
	tools: AppSurfaceTool[];
} & CatalogMcpSurface;

/** Groups tool reads that share one selection in the batched surface load. */
function toolSelectionKey(options: ToolSelectionOptions): string {
	// Sorted so two requests for the same set in a different order share a group.
	const toolIds = [...(options.toolIds ?? [])].sort().join(",");
	const prefixes = [...(options.endpointPrefixes ?? [])].sort().join(",");
	return `${toolIds}\0${prefixes}\0${options.projection ?? "definition"}\0${options.schemaChars === false ? "nochars" : "chars"}`;
}

/** Enabled, live tools of `appIds` matching one selection, in surface order. */
function buildAppSurfaceToolsStatement(
	db: DbClient,
	appIds: string[],
	options: ToolSelectionOptions,
) {
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select(
			options.projection === "contract"
				? {
						...getColumns(appTools),
						...(options.schemaChars === false
							? {}
							: {
									inputSchemaChars:
										sql<number>`${coreStore(db) === "postgres" ? sql`length(regexp_replace(${appTools.inputSchema}::text, ${String.raw`("(?:[^"\\]|\\.)*")|\s+`}, ${String.raw`\1`}, 'g'))` : sql`length(${appTools.inputSchema})`}`
											.mapWith(Number)
											.as("input_schema_chars"),
								}),
						inputSchema: (coreStore(db) === "postgres"
							? sql`'{"type":"object"}'::jsonb`
							: sql`'{"type":"object"}'`
						)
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
				anyIds(db, appTools.appId, appIds),
				...buildToolSelectionConditions(db, options),
			),
		)
		.orderBy(
			sql`${appTools.sortOrder} ASC NULLS FIRST`,
			sql`${appTools.createdAt} ASC NULLS FIRST`,
		);
}

/** CSP rows of every tool of `appIds`; tool count never adds a statement. */
function buildAppSurfaceCspStatement(db: DbClient, appIds: string[]) {
	const appToolCspDomains = coreTable(db, schemaAppToolCspDomains);
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select(getColumns(appToolCspDomains))
		.from(appToolCspDomains)
		.innerJoin(appTools, eq(appTools.id, appToolCspDomains.appToolId))
		.where(anyIds(db, appTools.appId, appIds));
}

/**
 * Hydrate resolved apps into tool surfaces with a constant number of round
 * trips, whatever the number of apps, selections or organizations: one batch
 * for tools (one statement per distinct selection), CSP and catalog, then at
 * most one connection-resource batch. Postgres pays a network round trip per
 * statement outside a batch, so nothing here reads per app.
 *
 * `entries` is positional; a `null` entry yields `null`. Per-app ordering is
 * preserved exactly: `app_tools` is ordered by (sort_order, created_at) and
 * then grouped by app, which restricts to the same relative order a single-app
 * query produced. CSP and catalog data are loaded for definition-projection
 * apps only.
 */
export async function hydrateAppSurfaces(
	db: DbClient,
	entries: ReadonlyArray<{ app: AppRow; options: ToolSelectionOptions } | null>,
): Promise<Array<LoadedAppSurface | null>> {
	const selectionGroups = new Map<
		string,
		{ options: ToolSelectionOptions; appIds: string[] }
	>();
	for (const entry of entries) {
		if (!entry || entry.options.includeTools === false) continue;
		const key = toolSelectionKey(entry.options);
		const group = selectionGroups.get(key) ?? {
			options: entry.options,
			appIds: [],
		};
		if (!group.appIds.includes(entry.app.id)) group.appIds.push(entry.app.id);
		selectionGroups.set(key, group);
	}
	const definitionApps = [
		...new Map(
			entries.flatMap((entry) =>
				entry && entry.options.projection !== "contract"
					? [[entry.app.id, entry.app] as const]
					: [],
			),
		).values(),
	];
	const catalogAppIds = [
		...new Set(
			definitionApps.flatMap((app) => {
				const catalogAppId = sharedCatalogEndpointId(app);
				return catalogAppId ? [catalogAppId] : [];
			}),
		),
	];

	const groups = [...selectionGroups];
	const toolReads = groups.map(([, group]) =>
		buildAppSurfaceToolsStatement(db, group.appIds, group.options),
	);
	const cspReads = definitionApps.length
		? [
				buildAppSurfaceCspStatement(
					db,
					definitionApps.map((app) => app.id),
				),
			]
		: [];
	const catalogReads = catalogAppIds.length
		? buildCatalogMcpSurfaceStatements(db, catalogAppIds)
		: [];
	const statements = [...toolReads, ...cspReads, ...catalogReads];
	// One round trip for every read above.
	const results: unknown[] = statements.length
		? await db.batch(batchNonEmpty(statements))
		: [];

	let cursor = 0;
	const toolsBySelection = new Map<string, Map<string, AppSurfaceToolRow[]>>();
	for (const [key, group] of groups) {
		const rows = results[cursor++] as AppSurfaceToolRow[];
		const byApp = new Map(
			group.appIds.map((id) => [id, [] as AppSurfaceToolRow[]]),
		);
		const seen = new Set<string>();
		for (const row of rows) {
			if (seen.has(row.id)) continue;
			seen.add(row.id);
			byApp.get(row.appId)?.push(row);
		}
		for (const list of byApp.values()) list.sort(compareAppToolOrder);
		toolsBySelection.set(key, byApp);
	}
	const toolCspByToolId = new Map<string, AppToolCspRow[]>();
	if (cspReads.length) {
		for (const row of results[cursor++] as AppToolCspRow[]) {
			const list = toolCspByToolId.get(row.appToolId) ?? [];
			list.push(row);
			toolCspByToolId.set(row.appToolId, list);
		}
	}
	const catalogSurfaces = catalogReads.length
		? groupCatalogMcpSurfaces(
				catalogAppIds,
				results.slice(cursor, cursor + 4) as unknown as CatalogMcpSurfaceRows,
			)
		: new Map<string, CatalogMcpSurface>();

	const prepared = entries.map((entry) => {
		if (!entry) return null;
		const { app, options } = entry;
		const tools =
			options.includeTools === false
				? []
				: (toolsBySelection.get(toolSelectionKey(options))?.get(app.id) ?? []);
		return {
			app,
			tools: tools.map((tool) => ({
				...tool,
				toolCspDomains: (toolCspByToolId.get(tool.id) ?? []).map((domain) => ({
					toolId: tool.toolId,
					domainType: domain.domainType,
					domainUrl: domain.domainUrl,
					active: domain.active ?? true,
				})),
			})),
			catalog:
				catalogSurfaces.get(sharedCatalogEndpointId(app) ?? "") ??
				emptyCatalogMcpSurface(),
		};
	});
	// One connection-resource round trip for every organization, not per app.
	const filteredTools = await filterAppConnectionResourceToolsForApps(
		db,
		prepared.flatMap((entry) =>
			entry ? [{ app: entry.app, tools: entry.tools }] : [],
		),
	);
	let filteredCursor = 0;
	return prepared.map((entry) => {
		if (!entry) return null;
		const tools = filteredTools[filteredCursor++] ?? [];
		return { app: entry.app, tools, ...entry.catalog };
	});
}

export async function hydrateAppSurface(
	db: DbClient,
	app: AppRow,
	options: ToolSelectionOptions | undefined,
): Promise<LoadedAppSurface> {
	const [surface] = await hydrateAppSurfaces(db, [
		{ app, options: options ?? {} },
	]);
	return surface!;
}
