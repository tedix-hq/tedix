/** Hydrated app surfaces: tools, CSP domains and shared catalog MCP rows. */

import type { DbClient } from "../client";
import type { AppMetadata, apps as schemaApps } from "../schema/apps";
import type { appToolCspDomains as schemaAppToolCspDomains } from "../schema/configuration";
import type { appTools as schemaAppTools } from "../schema/tools";
import { batchNonEmpty } from "../utils/batch";
import {
	buildAppSiteStatement,
	buildAppSurfaceCspStatement,
	buildAppSurfaceToolsStatement,
	buildCatalogMcpSurfaceStatements,
	type CatalogMcpSurface,
	type CatalogMcpSurfaceRows,
	emptyCatalogMcpSurface,
	groupCatalogMcpSurfaces,
} from "./app-catalog-surface-statements";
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

function sharedCatalogEndpointId(app: AppRow) {
	const metadata = app.metadata as AppMetadata | null;
	const config = metadata?.mcpConfig;
	return config?.tenantMcpEndpointRequired || config?.tenantMcpBinding
		? null
		: app.catalogAppId;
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
	/** Slug of the CMS site this app authors, from `cms_sites.authoring_app_id`. */
	cmsSite: string | null;
	/** Slug of the owning organization; null when the app mounts no other app. */
	organizationSlug: string | null;
} & CatalogMcpSurface;

/** Groups tool reads that share one selection in the batched surface load. */
function toolSelectionKey(options: ToolSelectionOptions): string {
	// Sorted so two requests for the same set in a different order share a group.
	const toolIds = [...(options.toolIds ?? [])].sort().join(",");
	const prefixes = [...(options.endpointPrefixes ?? [])].sort().join(",");
	return `${toolIds}\0${prefixes}\0${options.projection ?? "definition"}\0${options.schemaChars === false ? "nochars" : "chars"}`;
}

/**
 * Hydrate resolved apps into tool surfaces with a constant number of round
 * trips, whatever the number of apps, selections or organizations: one batch
 * for tools (one statement per distinct selection), CSP, site slugs and catalog, then at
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
	// Only a mounting app selects a CMS or docs site for the shared app it
	// mounts, so an app without aggregate entries needs neither slug.
	const proxyAppIds = [
		...new Set(
			entries.flatMap((entry) => {
				const metadata = entry?.app.metadata as AppMetadata | null | undefined;
				const mounts = metadata?.mcpConfig?.aggregateApps;
				return entry && Array.isArray(mounts) && mounts.length
					? [entry.app.id]
					: [];
			}),
		),
	];
	const siteReads = proxyAppIds.length
		? [buildAppSiteStatement(db, proxyAppIds)]
		: [];
	const statements = [...toolReads, ...cspReads, ...siteReads, ...catalogReads];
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
	type AppSiteRow = Awaited<ReturnType<typeof buildAppSiteStatement>>[number];
	const siteByAppId = new Map<string, AppSiteRow>();
	if (siteReads.length) {
		for (const row of results[cursor++] as AppSiteRow[])
			siteByAppId.set(row.appId, row);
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
		return {
			app: entry.app,
			tools,
			cmsSite: siteByAppId.get(entry.app.id)?.siteSlug ?? null,
			organizationSlug: siteByAppId.get(entry.app.id)?.organizationSlug ?? null,
			...entry.catalog,
		};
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
