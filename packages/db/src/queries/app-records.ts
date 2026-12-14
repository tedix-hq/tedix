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
	jsonType,
	pgTextArray,
} from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import { getInstallationTrustPolicy } from "./installation-trust";
import { and, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { AppMetadata, NewApp } from "../schema/apps";
import { apps as schemaApps } from "../schema/apps";
import { providerInstallations as schemaProviderInstallations } from "../schema/provider-installations";
import { appTools as schemaAppTools } from "../schema/tools";
import { aggregateAppEntryMatchesSql } from "./aggregate-app-links";
import { toolDefinitionIsLive } from "./tool-review-visibility";
import { filterAppConnectionResourceTools } from "./app-connection-resource-access";
import {
	hydrateAppSurface,
	hydrateAppSurfaces,
	type LoadedAppSurface,
	type ToolSelectionOptions,
} from "./app-catalog-surface";
import { aggregateSourceAllowed } from "./app-aggregate-sources";
import {
	aggregateArrayCollect,
	aggregateArrayRead,
	aggregateArrayRows,
} from "./app-gateway-membership";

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
