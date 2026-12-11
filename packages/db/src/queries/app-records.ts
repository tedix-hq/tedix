/**
 * Core app record and hydrated-surface queries.
 *
 * Kept separate from the compatibility query barrel so an app lookup does not
 * evaluate every unrelated DB query module in a fresh Worker isolate.
 */

import { readIdentityRoutingValue } from "../identity-routing-cache";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonType,
	pgTextArray,
} from "../core-store/dialect";
import { batchNonEmpty } from "../utils/batch";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveConnectionResourceAccess } from "@tedix/api-contract/utils/connection-resource-policy";
import { buildOrganizationConnectionInstancesStatement } from "./connection-instances";
import {
	buildOrganizationConnectionLimitsStatement,
	organizationConnectionAllowedResources,
} from "./connection-providers";
import type { InstallationTrustPolicy } from "@tedix/api-contract/schemas/installation-trust";
import { getInstallationTrustPolicy } from "./installation-trust";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	exists,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type { AppMetadata, NewApp } from "../schema/apps";
import { apps as schemaApps } from "../schema/apps";
import {
	appCatalog as schemaAppCatalog,
	appCatalogMcpPrompts as schemaAppCatalogMcpPrompts,
	appCatalogMcpResources as schemaAppCatalogMcpResources,
	appCatalogMcpResourceTemplates as schemaAppCatalogMcpResourceTemplates,
} from "../schema/catalog";
import { appToolCspDomains as schemaAppToolCspDomains } from "../schema/configuration";
import { providerInstallations as schemaProviderInstallations } from "../schema/provider-installations";
import { appTools as schemaAppTools } from "../schema/tools";
import { aggregateAppEntryMatchesSql } from "./aggregate-app-links";
import { toolDefinitionIsLive } from "./tool-review-visibility";

type AppToolConfig = typeof schemaAppTools.$inferSelect.config;

type ConnectionToolCandidate<T extends { config: AppToolConfig }> = {
	tool: T;
	config: AppToolConfig;
	auth: Record<string, unknown> | undefined;
	providerId: string | undefined;
	instanceId: string | undefined;
	bypass: boolean;
};

function appConnectionToolCandidates<T extends { config: AppToolConfig }>(
	app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">,
	tools: T[],
): ConnectionToolCandidate<T>[] {
	const defaults = app.metadata?.mcpConfig;
	return tools.map((tool) => {
		const config = tool.config;
		const authValue = config?.auth;
		const auth = isRecord(authValue) ? authValue : undefined;
		const ownProvider =
			typeof auth?.connectionId === "string" ? auth.connectionId : undefined;
		const providerId =
			defaults?.connectionProviderId ??
			(auth?.type === "connection" ? ownProvider : undefined);
		const inherited = Boolean(defaults?.connectionProviderId);
		const instanceId =
			typeof auth?.connectionInstanceId === "string"
				? auth.connectionInstanceId
				: inherited
					? defaults?.connectionInstanceId
					: undefined;
		const scope =
			defaults?.connectionScope ??
			auth?.credentialScope ??
			auth?.scope ??
			"tenant";
		return {
			tool,
			config,
			auth,
			providerId,
			instanceId,
			bypass: !providerId || scope === "user",
		};
	});
}

type AppConnectionResourceAccess = {
	providerLimits: Map<
		string,
		ReturnType<
			typeof organizationConnectionAllowedResources
		>[number]["allowedResources"]
	>;
	instances: Map<
		string,
		Awaited<
			ReturnType<typeof buildOrganizationConnectionInstancesStatement>
		>[number]
	>;
};

const connectionInstanceKey = (providerId: string, id: string) =>
	JSON.stringify([providerId, id]);

type ConnectionAccessNeed = {
	providerIds: Set<string>;
	pairs: Map<string, { providerId: string; id: string }>;
};

/**
 * Provider limits and instance rows for every organization that needs them,
 * in one round trip: one organizations read and one instance read across all
 * organizations, batched together. A missing organization fails closed.
 */
async function loadAppConnectionResourceAccess(
	db: DbClient,
	needs: ReadonlyMap<string, ConnectionAccessNeed>,
): Promise<Map<string, AppConnectionResourceAccess>> {
	const out = new Map<string, AppConnectionResourceAccess>();
	if (!needs.size) return out;
	const triples = [...needs].flatMap(([organizationId, need]) =>
		[...need.pairs.values()].map((pair) => ({ organizationId, ...pair })),
	);
	const limitsRead = buildOrganizationConnectionLimitsStatement(db, [
		...needs.keys(),
	]);
	const [organizationRows, instanceRows] = triples.length
		? await db.batch([
				limitsRead,
				buildOrganizationConnectionInstancesStatement(db, triples),
			])
		: [await limitsRead, []];
	const organizationById = new Map(
		organizationRows.map((row) => [row.organizationId, row]),
	);
	for (const [organizationId, need] of needs) {
		const policies = organizationConnectionAllowedResources(
			organizationById.get(organizationId),
			[...need.providerIds],
		);
		out.set(organizationId, {
			providerLimits: new Map(
				policies.map((row) => [row.providerId, row.allowedResources]),
			),
			instances: new Map(
				instanceRows
					.filter((row) => row.organizationId === organizationId)
					.map((row) => [connectionInstanceKey(row.providerId, row.id), row]),
			),
		});
	}
	return out;
}

function applyAppConnectionResourceAccess<T extends { config: AppToolConfig }>(
	candidates: ConnectionToolCandidate<T>[],
	access: AppConnectionResourceAccess,
): T[] {
	return candidates
		.filter(({ config, auth, providerId, instanceId, bypass }) => {
			if (bypass || !providerId) return true;
			const allowedResources = access.providerLimits.get(providerId) ?? null;
			const effectiveConfig =
				auth?.type && auth.type !== "connection"
					? config
					: {
							...config,
							auth: { ...auth, type: "connection", connectionId: providerId },
						};
			if (
				!resolveConnectionResourceAccess({
					allowedResources,
					providerId,
					config: effectiveConfig,
				}).allowed
			)
				return false;
			if (!instanceId) return true;
			const instance = access.instances.get(
				connectionInstanceKey(providerId, instanceId),
			);
			return Boolean(
				instance &&
				resolveConnectionResourceAccess({
					allowedResources,
					additionalLimits: [instance.allowedResources],
					providerId,
					config: effectiveConfig,
				}).allowed,
			);
		})
		.map((candidate) => candidate.tool);
}

/** Apply the execution resolver to the tools offered by discovery and skill binding. */
export async function filterAppConnectionResourceTools<
	T extends { config: AppToolConfig },
>(
	db: DbClient,
	app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">,
	tools: T[],
): Promise<T[]> {
	const [filtered] = await filterAppConnectionResourceToolsForApps(db, [
		{ app, tools },
	]);
	return filtered ?? tools;
}

/**
 * Batched {@link filterAppConnectionResourceTools}: at most one round trip for
 * every app and organization together. Per-app evaluation is unchanged.
 */
export async function filterAppConnectionResourceToolsForApps<
	T extends { config: AppToolConfig },
>(
	db: DbClient,
	entries: ReadonlyArray<{
		app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">;
		tools: T[];
	}>,
): Promise<T[][]> {
	const prepared = entries.map(({ app, tools }) => ({
		app,
		tools,
		candidates: appConnectionToolCandidates(app, tools),
	}));
	const needs = new Map<string, ConnectionAccessNeed>();
	for (const { app, candidates } of prepared) {
		const tenant = candidates.filter((candidate) => !candidate.bypass);
		if (!tenant.length) continue;
		let need = needs.get(app.organizationId);
		if (!need) {
			need = { providerIds: new Set(), pairs: new Map() };
			needs.set(app.organizationId, need);
		}
		for (const candidate of tenant) {
			if (candidate.providerId) need.providerIds.add(candidate.providerId);
			if (candidate.providerId && candidate.instanceId) {
				const pair = {
					providerId: candidate.providerId,
					id: candidate.instanceId,
				};
				need.pairs.set(connectionInstanceKey(pair.providerId, pair.id), pair);
			}
		}
	}
	const accessByOrg = await loadAppConnectionResourceAccess(db, needs);
	return prepared.map(({ app, tools, candidates }) => {
		if (!candidates.some((candidate) => !candidate.bypass)) return tools;
		return applyAppConnectionResourceAccess(
			candidates,
			accessByOrg.get(app.organizationId)!,
		);
	});
}

type ToolSelectionOptions = {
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
		const nested =
			coreStore(db) === "postgres"
				? sql`translate(${endpoint}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(prefix.value || '/%', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`
				: sql`${endpoint} LIKE prefix.value || '/%'`;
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
type LoadedAppSurface = {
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
async function hydrateAppSurfaces(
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

async function hydrateAppSurface(
	db: DbClient,
	app: AppRow,
	options: ToolSelectionOptions | undefined,
): Promise<LoadedAppSurface> {
	const [surface] = await hydrateAppSurfaces(db, [
		{ app, options: options ?? {} },
	]);
	return surface!;
}

// ============================================================================
// App Queries
// ============================================================================

/**
 * Get app by ID
 */
export async function getAppById(db: DbClient, id: string) {
	return readIdentityRoutingValue(db, ["app-id", id], async () => {
		return db.query.apps.findFirst({ where: { id } });
	});
}

/**
 * Get an app only when it belongs to the requested organization.
 *
 * Tenant-facing callers should prefer this over fetching by id and checking
 * ownership afterward: the organization predicate stays in the D1 statement,
 * so a foreign row never crosses the query boundary.
 */
export async function getAppByIdForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
) {
	return readIdentityRoutingValue(
		db,
		["app-org-id", organizationId, id],
		async () => {
			return db.query.apps.findFirst({ where: { id, organizationId } });
		},
	);
}

/** Ownership and row identity checks must not hydrate input/output schemas. */
export async function getAppPolicyMountMetadataForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
) {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const [app] = await db
		.select({
			id: apps.id,
			slug: apps.slug,
			organizationId: apps.organizationId,
			metadata: apps.metadata,
		})
		.from(apps)
		.where(and(eq(apps.id, id), eq(apps.organizationId, organizationId)))
		.limit(1);
	if (!app) return null;
	const rows = await db
		.select({
			id: appTools.id,
			toolId: appTools.toolId,
			config: appTools.config,
		})
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, id),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
			),
		)
		.orderBy(
			sql`${appTools.sortOrder} ASC NULLS FIRST`,
			sql`${appTools.createdAt} ASC NULLS FIRST`,
		);
	const tools = await filterAppConnectionResourceTools(db, app, rows);
	return { app, tools: tools.map(({ id, toolId }) => ({ id, toolId })) };
}

/**
 * Get an organization-owned app by ID with enabled tools (and tool type
 * metadata). The app ownership predicate is evaluated before any child rows
 * are loaded.
 */
export async function getAppByIdWithToolsForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
	options?: ToolSelectionOptions,
) {
	const apps = coreTable(db, schemaApps);
	const [app] = await db
		.select()
		.from(apps)
		.where(and(eq(apps.id, id), eq(apps.organizationId, organizationId)))
		.limit(1);
	if (!app) return null;
	return hydrateAppSurface(db, app, options);
}

/**
 * Get app by slug with enabled tools (and tool type metadata)
 * Used by MCP to load tools quickly in one pass.
 */
export async function getAppBySlugWithTools(
	db: DbClient,
	slug: string,
	options?: ToolSelectionOptions,
) {
	const apps = coreTable(db, schemaApps);
	const app = await readIdentityRoutingValue(
		db,
		["app-surface-slug", slug],
		async () => {
			const [row] = await db
				.select()
				.from(apps)
				.where(eq(apps.slug, slug))
				.limit(1);
			return row;
		},
	);
	if (!app) return null;
	return hydrateAppSurface(db, app, options);
}

/**
 * One aggregate entry to resolve. `appId`, when present, wins over `slug`: the
 * entry resolves by its stable id and `slug` is only the display/fallback name
 * stored beside it. `hostOrganizationId` names the organization of the app
 * whose `aggregateApps` holds the entry. Both id and legacy slug entries
 * must pass the aggregate ownership rule when a host is supplied (see
 * {@link aggregateSourceAllowed}).
 */
export type AppSurfaceRequest = {
	slug: string;
	appId?: string;
	hostOrganizationId?: string;
} & ToolSelectionOptions;

/** Cross-organization aggregate access needs an installation or provider grant. */
function aggregateSourceAllowed(
	hostOrganizationId: string,
	sourceOrganizationId: string,
	trust: InstallationTrustPolicy | null,
	providerGrants: ReadonlySet<string>,
): boolean {
	return (
		sourceOrganizationId === hostOrganizationId ||
		providerGrants.has(`${sourceOrganizationId}:${hostOrganizationId}`) ||
		trust?.aggregate.sharedSourceOrganizationIds.includes(
			sourceOrganizationId,
		) === true ||
		trust?.aggregate.aggregateHostOrganizationIds.includes(
			hostOrganizationId,
		) === true
	);
}

/** Read aggregate authority once for a batch of source organizations. */
export async function getAggregateAllowedSourceOrganizationIds(
	db: DbClient,
	hostOrganizationId: string,
	sourceOrganizationIds: string[],
): Promise<Set<string>> {
	const providerInstallations = coreTable(db, schemaProviderInstallations);
	const allowed = new Set<string>();
	const foreign = [...new Set(sourceOrganizationIds)].filter((id) => {
		if (id !== hostOrganizationId) return true;
		allowed.add(id);
		return false;
	});
	if (foreign.length === 0) return allowed;
	const trust = await getInstallationTrustPolicy(db);
	const remaining = foreign.filter((id) => {
		if (!aggregateSourceAllowed(hostOrganizationId, id, trust, new Set()))
			return true;
		allowed.add(id);
		return false;
	});
	if (remaining.length) {
		const grants = await db
			.select({
				sourceOrganizationId: providerInstallations.providerOrganizationId,
			})
			.from(providerInstallations)
			.where(
				and(
					eq(providerInstallations.status, "active"),
					eq(providerInstallations.customerOrganizationId, hostOrganizationId),
					anyIds(db, providerInstallations.providerOrganizationId, remaining),
				),
			);
		for (const grant of grants) allowed.add(grant.sourceOrganizationId);
	}
	return allowed;
}

/** The same ownership rule used by app writes, discovery, preview and skill binding. */
export async function isAggregateSourceAllowed(
	db: DbClient,
	hostOrganizationId: string,
	sourceOrganizationId: string,
): Promise<boolean> {
	return (
		await getAggregateAllowedSourceOrganizationIds(db, hostOrganizationId, [
			sourceOrganizationId,
		])
	).has(sourceOrganizationId);
}

/** Result element of {@link getAppsBySlugsWithTools}; `null` = slug not found. */
export type AppSurfaceResult = LoadedAppSurface | null;

/**
 * Batched {@link getAppBySlugWithTools} — one apps/api invocation for MANY apps.
 *
 * The MCP aggregate rebuild resolves ~40 apps and was issuing one
 * `apps.getBySlugWithTools` per app. Each apps/api invocation pays a cold-isolate
 * startup cost, so that fan-out pushed entries past the per-entry deadline and
 * degraded the surface.
 *
 * The results array is POSITIONALLY parallel to `requests`: index i is the
 * surface for `requests[i]`, and `null` means that slug does not exist. A caller
 * can therefore always tell "this app has no tools" (`tools: []`) from "this app
 * was never resolved" (absent / null) without a second lookup. Duplicate slugs
 * with different tool selections are legal and each gets its own entry.
 *
 * Round trips are constant in the number of entries: one apps read, the
 * ownership facts only when a target sits outside its host, then the
 * {@link hydrateAppSurfaces} batches.
 */
export async function getAppsBySlugsWithTools(
	db: DbClient,
	requests: AppSurfaceRequest[],
): Promise<AppSurfaceResult[]> {
	const apps = coreTable(db, schemaApps);
	const providerInstallations = coreTable(db, schemaProviderInstallations);
	if (requests.length === 0) return [];

	// ── apps ──────────────────────────────────────────────────────────────
	// An entry with `appId` resolves by id; only entries without one fall
	// back to the slug lookup. Both sets share one statement.
	const slugs = [
		...new Set(requests.filter((r) => !r.appId).map((r) => r.slug)),
	];
	const ids = [
		...new Set(requests.map((r) => r.appId).filter((id): id is string => !!id)),
	];
	const bySlug = slugs.length ? anyIds(db, apps.slug, slugs) : undefined;
	const byId = ids.length ? anyIds(db, apps.id, ids) : undefined;
	// D1 can scan apps for an OR over two JSON sets. Find matching IDs
	// separately so each branch can seek its index, then load those rows once.
	const matches =
		bySlug && byId && coreStore(db) === "d1"
			? // bound-params: one JSON parameter per anyIds() branch in the subquery.
				inArray(
					apps.id,
					db
						.select({ id: apps.id })
						.from(apps)
						.where(bySlug)
						.unionAll(db.select({ id: apps.id }).from(apps).where(byId)),
				)
			: or(bySlug, byId);
	// Resolve references directly. Caching arbitrary batches puts primary D1
	// cache-ledger writes on the discovery path.
	const rows = await db.select().from(apps).where(matches);
	const slugSet = new Set(slugs);
	const idSet = new Set(ids);
	const slugRows = rows.filter((app) => slugSet.has(app.slug));
	const appBySlug = new Map(slugRows.map((app) => [app.slug, app]));
	const appById = new Map(
		rows.filter((app) => idSet.has(app.id)).map((app) => [app.id, app]),
	);

	const requestedApp = (request: AppSurfaceRequest) =>
		request.appId
			? appById.get(request.appId)
			: (slugRows.find(
					(app) =>
						app.slug === request.slug &&
						app.organizationId === request.hostOrganizationId,
				) ?? appBySlug.get(request.slug));

	// Ownership facts for every source whose target sits outside its host.
	const orgIds = new Set<string>();
	for (const request of requests) {
		const target = requestedApp(request);
		if (!target || !request.hostOrganizationId) continue;
		if (target.organizationId === request.hostOrganizationId) continue;
		orgIds.add(target.organizationId);
		orgIds.add(request.hostOrganizationId);
	}
	const trust = orgIds.size ? await getInstallationTrustPolicy(db) : null;
	const providerGrants = new Set<string>();
	if (orgIds.size) {
		const grants = await db
			.select({
				providerOrganizationId: providerInstallations.providerOrganizationId,
				customerOrganizationId: providerInstallations.customerOrganizationId,
			})
			.from(providerInstallations)
			.where(
				and(
					eq(providerInstallations.status, "active"),
					anyIds(db, providerInstallations.providerOrganizationId, [...orgIds]),
				),
			);
		for (const row of grants) {
			if (!orgIds.has(row.customerOrganizationId)) continue;
			providerGrants.add(
				`${row.providerOrganizationId}:${row.customerOrganizationId}`,
			);
		}
	}

	// Positionally parallel to `requests`. An id entry without a host, or
	// whose target the ownership rule refuses, is unresolved (`null`) —
	// never silently re-resolved by its slug.
	return hydrateAppSurfaces(
		db,
		requests.map((request) => {
			const target = requestedApp(request);
			if (!target) return null;
			const allowed = request.hostOrganizationId
				? aggregateSourceAllowed(
						request.hostOrganizationId,
						target.organizationId,
						trust,
						providerGrants,
					)
				: !request.appId;
			if (!allowed) return null;
			return {
				app: target,
				options: {
					toolIds: request.toolIds,
					endpointPrefixes: request.endpointPrefixes,
					projection: request.projection,
					schemaChars: request.schemaChars,
					includeTools: request.includeTools,
				},
			};
		}),
	);
}

/**
 * Get app by domain
 * Checks both primaryDomain (e.g., "tedix.dev") and customMcpDomain (e.g., "mcp.tedix.dev")
 * Custom MCP domains allow apps to use their own TLD for AI app submissions
 */
export async function getAppByDomain(db: DbClient, domain: string) {
	return readIdentityRoutingValue(db, ["app-domain", domain], async () => {
		const apps = coreTable(db, schemaApps);
		const rows = await db
			.select()
			.from(apps)
			.where(
				or(eq(apps.primaryDomain, domain), eq(apps.customMcpDomain, domain)),
			)
			.limit(1);
		return rows[0] ?? undefined;
	});
}

/**
 * List all apps with pagination
 */
export async function listApps(
	db: DbClient,
	opts?: { limit?: number; offset?: number },
) {
	const apps = coreTable(db, schemaApps);
	return db
		.select()
		.from(apps)
		.orderBy(desc(apps.createdAt))
		.limit(opts?.limit ?? 50)
		.offset(opts?.offset ?? 0);
}

/**
 * List apps by visibility
 * Used by TedixMcpAgent to get public apps for cross-app search
 */
/**
 * Create a new app
 */
export async function createApp(
	db: DbClient,
	data: Omit<NewApp, "id" | "createdAt" | "updatedAt">,
) {
	const apps = coreTable(db, schemaApps);
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	await db.insert(apps).values({
		...data,
		id,
		createdAt: now,
		updatedAt: now,
	});

	return getAppById(db, id);
}

export async function createAppWithId(db: DbClient, data: NewApp) {
	const apps = coreTable(db, schemaApps);
	await db.insert(apps).values(data);
	return getAppById(db, data.id);
}

/**
 * Update an app
 */
export async function updateApp(
	db: DbClient,
	id: string,
	data: Partial<Omit<NewApp, "id" | "createdAt">>,
) {
	const apps = coreTable(db, schemaApps);
	const now = new Date().toISOString();

	await db
		.update(apps)
		.set({
			...data,
			updatedAt: now,
		})
		.where(eq(apps.id, id));

	return getAppById(db, id);
}

/**
 * Upsert an app (create or update if exists by domain)
 * This handles race conditions when multiple sources try to create the same app
 *
 * Delete an app
 * @returns true if deletion was successful (no error thrown)
 */
/**
 * Delete an app and, in the same batch, remove every `aggregateApps` /
 * `inactiveAggregateApps` entry that links to it from the other apps of its
 * organization (by id, or by slug for entries written before ids were stored).
 * Links from other organizations are left alone.
 */
export async function deleteApp(db: DbClient, id: string): Promise<boolean> {
	const apps = coreTable(db, schemaApps);
	const [target] = await db
		.select({
			id: apps.id,
			organizationId: apps.organizationId,
			slug: apps.slug,
		})
		.from(apps)
		.where(eq(apps.id, id))
		.limit(1);
	const remove = db.delete(apps).where(eq(apps.id, id));
	if (!target) {
		await remove;
		return true;
	}
	const matches = aggregateAppEntryMatchesSql(db, {
		appId: target.id,
		slug: target.slug,
	});
	const now = new Date().toISOString();
	const scrub = (path: string) => {
		const keys = path.slice(2).split(".");
		const array = aggregateArrayRead(db, apps.metadata, keys);
		const filtered = aggregateArrayCollect(db, array, sql`not ${matches}`);
		return db
			.update(apps)
			.set({
				metadata:
					coreStore(db) === "postgres"
						? sql`jsonb_set(${apps.metadata}, ${pgTextArray(keys)}::text[], ${filtered}, true)`
						: sql`json_set(${apps.metadata}, ${path}, json(${filtered}))`,
				updatedAt: now,
			})
			.where(
				and(
					eq(apps.organizationId, target.organizationId),
					sql`${apps.id} != ${target.id}`,
					sql`${jsonType(db, apps.metadata, keys)} = 'array'`,
					exists(
						db
							.select({ one: sql`1` })
							.from(aggregateArrayRows(db, array))
							.where(matches),
					),
				),
			);
	};
	await db.batch([
		scrub("$.mcpConfig.aggregateApps"),
		scrub("$.mcpConfig.inactiveAggregateApps"),
		remove,
	]);
	return true;
}

/**
 * Parse app metadata from JSON
 */
function coerceOptionalBoolean(value: unknown): boolean | undefined {
	if (value === 0) return false;
	if (value === 1) return true;
	if (typeof value === "boolean") return value;
	return undefined;
}

function normalizeAppMetadataBooleans(metadata: AppMetadata): AppMetadata {
	const capabilities = metadata.capabilities;
	if (capabilities) {
		const checkoutEnabled = coerceOptionalBoolean(
			capabilities.checkout?.enabled,
		);
		if (checkoutEnabled !== undefined && capabilities.checkout) {
			capabilities.checkout.enabled = checkoutEnabled;
		}
		const nativePayments = coerceOptionalBoolean(
			capabilities.checkout?.nativePayments,
		);
		if (nativePayments !== undefined && capabilities.checkout) {
			capabilities.checkout.nativePayments = nativePayments;
		}
		const cartEnabled = coerceOptionalBoolean(capabilities.cart?.enabled);
		if (cartEnabled !== undefined && capabilities.cart) {
			capabilities.cart.enabled = cartEnabled;
		}
		const persistCart = coerceOptionalBoolean(capabilities.cart?.persistCart);
		if (persistCart !== undefined && capabilities.cart) {
			capabilities.cart.persistCart = persistCart;
		}
		const wishlistEnabled = coerceOptionalBoolean(
			capabilities.wishlist?.enabled,
		);
		if (wishlistEnabled !== undefined && capabilities.wishlist) {
			capabilities.wishlist.enabled = wishlistEnabled;
		}
		const compareEnabled = coerceOptionalBoolean(capabilities.compare?.enabled);
		if (compareEnabled !== undefined && capabilities.compare) {
			capabilities.compare.enabled = compareEnabled;
		}
		const mapEnabled = coerceOptionalBoolean(capabilities.map?.enabled);
		if (mapEnabled !== undefined && capabilities.map) {
			capabilities.map.enabled = mapEnabled;
		}
		const externalCtaEnabled = coerceOptionalBoolean(
			capabilities.externalCta?.enabled,
		);
		if (externalCtaEnabled !== undefined && capabilities.externalCta) {
			capabilities.externalCta.enabled = externalCtaEnabled;
		}
		const externalOpenInNewTab = coerceOptionalBoolean(
			capabilities.externalCta?.openInNewTab,
		);
		if (externalOpenInNewTab !== undefined && capabilities.externalCta) {
			capabilities.externalCta.openInNewTab = externalOpenInNewTab;
		}
	}

	const blogEnabled = coerceOptionalBoolean(metadata.blogConfig?.enabled);
	if (blogEnabled !== undefined && metadata.blogConfig) {
		metadata.blogConfig.enabled = blogEnabled;
	}
	const sitemapEnabled = coerceOptionalBoolean(
		metadata.blogConfig?.sitemapEnabled,
	);
	if (sitemapEnabled !== undefined && metadata.blogConfig) {
		metadata.blogConfig.sitemapEnabled = sitemapEnabled;
	}
	const rssEnabled = coerceOptionalBoolean(metadata.blogConfig?.rssEnabled);
	if (rssEnabled !== undefined && metadata.blogConfig) {
		metadata.blogConfig.rssEnabled = rssEnabled;
	}
	const imageGenEnabled = coerceOptionalBoolean(
		metadata.blogConfig?.imageGeneration?.enabled,
	);
	if (imageGenEnabled !== undefined && metadata.blogConfig?.imageGeneration) {
		metadata.blogConfig.imageGeneration.enabled = imageGenEnabled;
	}

	const generateAnswers = coerceOptionalBoolean(
		metadata.contentConfig?.generateAnswers,
	);
	if (generateAnswers !== undefined && metadata.contentConfig) {
		metadata.contentConfig.generateAnswers = generateAnswers;
	}

	return metadata;
}

export function getAppMetadataJson(app: {
	metadata?: unknown;
}): AppMetadata | null {
	if (!app.metadata) return null;

	try {
		// Drizzle mode: "json" auto-deserializes; handle legacy string case defensively
		const metadata =
			typeof app.metadata === "string"
				? (JSON.parse(app.metadata) as AppMetadata)
				: (app.metadata as AppMetadata);
		if (!metadata) return null;
		return normalizeAppMetadataBooleans(metadata);
	} catch {
		return null;
	}
}

/**
 * Update app metadata (partial merge)
 */
export async function updateAppMetadata(
	db: DbClient,
	appId: string,
	metadata: Partial<AppMetadata>,
) {
	const app = await getAppById(db, appId);
	if (!app) throw new Error(`App not found: ${appId}`);

	const existingMetadata = getAppMetadataJson(app) || {};
	const mergedMetadata = {
		...existingMetadata,
		...metadata,
	};

	return updateApp(db, appId, {
		metadata: mergedMetadata as AppMetadata,
	});
}

function aggregateArrayRead(
	db: DbClient,
	metadata: SQLWrapper,
	path: readonly string[],
) {
	const value = jsonRead(db, metadata, path, "json");
	return coreStore(db) === "postgres"
		? sql`coalesce(nullif(${value}, 'null'::jsonb), '[]'::jsonb)`
		: sql`coalesce(${value}, json('[]'))`;
}

function aggregateArrayRows(db: DbQueryClient, array: SQL) {
	return coreStore(db) === "postgres"
		? sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${array}) = 'array' THEN ${array} ELSE '[]'::jsonb END) WITH ORDINALITY AS aggregate_entry(value, position)`
		: sql`json_each(${array}) AS aggregate_entry`;
}

function aggregateArrayCollect(
	db: DbQueryClient,
	array: SQL,
	where: SQL,
	value?: SQL,
) {
	return coreStore(db) === "postgres"
		? sql`(select coalesce(jsonb_agg(${value ?? sql`value`} ORDER BY position), '[]'::jsonb) from ${aggregateArrayRows(db, array)} where ${where})`
		: sql`(select coalesce(json_group_array(${value ?? sql`json(value)`}), json('[]')) from ${aggregateArrayRows(db, array)} where ${where})`;
}

function aggregateArrayAppend(db: DbClient, left: SQL, right: SQL) {
	return coreStore(db) === "postgres"
		? sql`(${left} || ${right})`
		: sql`(select json_group_array(json(value)) from (select value from json_each(${left}) union all select value from json_each(${right})))`;
}

function aggregateArraySize(db: DbClient, array: SQL) {
	return coreStore(db) === "postgres"
		? sql`jsonb_array_length(${array})`
		: sql`json_array_length(${array})`;
}

/** Replace stale CMS links for the same slug while retaining a configured prefix and restrictions. */
export async function upsertCmsGatewayMember(
	db: DbQueryClient,
	organizationId: string,
	gatewayId: string,
	member: {
		appId: string;
		slug: string;
		connectionLabel: string;
		prefix: string;
	},
) {
	const apps = coreTable(db, schemaApps);
	const pg = coreStore(db) === "postgres";
	const path = ["mcpConfig", "aggregateApps"];
	const empty = pg ? sql`'[]'::jsonb` : sql`json('[]')`;
	const members = sql`case when ${jsonType(db, apps.metadata, path)} = 'array' then ${jsonRead(db, apps.metadata, path, "json")} else ${empty} end`;
	const value = sql`value`;
	const matches = sql`coalesce(${jsonRead(db, value, ["appId"])} = ${member.appId} OR ${jsonRead(db, value, ["slug"])} = ${member.slug}, false)`;
	const prefix = sql`nullif(${jsonRead(db, value, ["prefix"])}, '')`;
	const position = pg ? sql`position` : sql`key`;
	const fresh = pg
		? sql`jsonb_build_object('appId', ${member.appId}::text, 'slug', ${member.slug}::text, 'connectionLabel', ${member.connectionLabel}::text, 'prefix', ${member.prefix}::text)`
		: sql`json_object('appId', ${member.appId}, 'slug', ${member.slug}, 'connectionLabel', ${member.connectionLabel}, 'prefix', ${member.prefix})`;
	const routingPrefix = sql`coalesce(${prefix}, ${member.prefix})`;
	const stamped = pg
		? sql`value || ${fresh} || jsonb_build_object('prefix', ${routingPrefix}::text)`
		: sql`json_set(json_patch(value, ${fresh}), '$.prefix', ${routingPrefix})`;
	const updated = sql`(select ${stamped} from ${aggregateArrayRows(db, members)} where ${matches} order by (${prefix} is not null) desc, ${position} limit 1)`;
	const nextMember = sql`coalesce(${updated}, ${fresh})`;
	const remaining = aggregateArrayCollect(db, members, sql`not ${matches}`);
	const next = pg
		? sql`${remaining} || jsonb_build_array(${nextMember})`
		: sql`json_insert(${remaining}, '$[#]', json(${nextMember}))`;
	const metadata = pg
		? sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}))`
		: sql`json_set(coalesce(${apps.metadata}, '{}'), '$.mcpConfig.aggregateApps', json(${next}))`;
	return db
		.update(apps)
		.set({ metadata, updatedAt: new Date().toISOString() })
		.where(and(eq(apps.id, gatewayId), eq(apps.organizationId, organizationId)))
		.returning({ id: apps.id });
}

/**
 * Atomically change only one gateway member; preserve all other metadata.
 *
 * Entries are matched by app id (slug for entries written before ids were
 * stored). Enabling stamps the member's current `{ appId, slug }` onto its
 * entry, so a renamed app stays linked and old slug-only entries gain an id.
 */
export async function setAppGatewayMembership(
	db: DbClient,
	organizationId: string,
	gatewayId: string,
	member: { appId: string; slug: string },
	enabled: boolean,
) {
	const apps = coreTable(db, schemaApps);
	const { appId, slug } = member;
	const matches = aggregateAppEntryMatchesSql(db, member);
	const pg = coreStore(db) === "postgres";
	const members = aggregateArrayRead(db, apps.metadata, [
		"mcpConfig",
		"aggregateApps",
	]);
	const inactive = aggregateArrayRead(db, apps.metadata, [
		"mcpConfig",
		"inactiveAggregateApps",
	]);
	const stamp = pg
		? sql`value || jsonb_build_object('appId', ${appId}::text, 'slug', ${slug}::text)`
		: sql`json_set(json(value), '$.appId', ${appId}, '$.slug', ${slug})`;
	const activeMatches = aggregateArrayCollect(db, members, matches);
	const savedMatches = aggregateArrayCollect(db, inactive, matches, stamp);
	const stampedMembers = aggregateArrayCollect(
		db,
		members,
		sql`true`,
		sql`case when ${matches} then ${stamp} else ${pg ? sql`value` : sql`json(value)`} end`,
	);
	const filtered = aggregateArrayCollect(db, members, sql`not ${matches}`);
	const inactiveFiltered = aggregateArrayCollect(
		db,
		inactive,
		sql`not ${matches}`,
	);
	const fresh = pg
		? sql`jsonb_build_array(jsonb_build_object('appId', ${appId}::text, 'slug', ${slug}::text))`
		: sql`json_array(json_object('appId', ${appId}, 'slug', ${slug}))`;
	const restored = sql`case when ${aggregateArraySize(db, savedMatches)} > 0 then ${savedMatches} else ${fresh} end`;
	const next = enabled
		? sql`case when ${aggregateArraySize(db, activeMatches)} > 0 then ${stampedMembers} else ${aggregateArrayAppend(db, members, restored)} end`
		: filtered;
	const nextInactive = enabled
		? inactiveFiltered
		: sql`case when ${aggregateArraySize(db, activeMatches)} = 0 then ${inactive} else ${aggregateArrayAppend(db, inactiveFiltered, activeMatches)} end`;
	const metadata = pg
		? sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}, 'inactiveAggregateApps', ${nextInactive}), true)`
		: sql`json_set(coalesce(${apps.metadata}, '{}'), '$.mcpConfig.aggregateApps', json(${next}), '$.mcpConfig.inactiveAggregateApps', json(${nextInactive}))`;
	return db
		.update(apps)
		.set({
			metadata,
			updatedAt: new Date().toISOString(),
		})
		.where(and(eq(apps.id, gatewayId), eq(apps.organizationId, organizationId)))
		.returning({ id: apps.id });
}

/** Source identity follows the same aggregate ownership rule as discovery and binding. */
export async function getAggregateConnectionSourceTool(
	db: DbClient,
	input: { organizationId: string; appId: string; toolId: string },
) {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const [source] = await db
		.select({
			organizationId: apps.organizationId,
			visibility: apps.visibility,
		})
		.from(apps)
		.where(eq(apps.id, input.appId))
		.limit(1);
	if (
		!source ||
		source.visibility === "disabled" ||
		!(await isAggregateSourceAllowed(
			db,
			input.organizationId,
			source.organizationId,
		))
	)
		return undefined;
	const [tool] = await db
		.select()
		.from(appTools)
		.where(
			and(eq(appTools.appId, input.appId), eq(appTools.toolId, input.toolId)),
		)
		.limit(1);
	return tool;
}
