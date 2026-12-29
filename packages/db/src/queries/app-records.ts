/** Core app record and hydrated-surface queries. */

import { pgTextArray } from "../core-store/pg-sql";
import { getInstallationTrustPolicy } from "./installation-trust";
import { and, eq, exists, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { AppMetadata, NewApp } from "../schema/apps";
import { apps } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { providerInstallations } from "../schema-pg/tables/routing";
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
import { getAppByUniqueSlug } from "./app-reference-metadata";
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
	return db.query.apps.findFirst({ where: { id } });
}

/**
 * Get an app only when it belongs to the requested organization.
 *
 * Tenant-facing callers should prefer this over fetching by id and checking
 * ownership afterward: the organization predicate stays in the SQL statement,
 * so a foreign row never crosses the query boundary.
 */
export async function getAppByIdForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
) {
	return db.query.apps.findFirst({ where: { id, organizationId } });
}

/** Ownership and row identity checks must not hydrate input/output schemas. */
export async function getAppPolicyMountMetadataForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
) {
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
	const [app] = await db
		.select()
		.from(apps)
		.where(and(eq(apps.id, id), eq(apps.organizationId, organizationId)))
		.limit(1);
	if (!app) return null;
	return hydrateAppSurface(db, app, options);
}

/**
 * {@link getAppByUniqueSlug} with enabled tools (and tool type metadata).
 * Used by MCP to load an app from its hostname in one pass, before any
 * organization is known.
 */
export async function getAppByUniqueSlugWithTools(
	db: DbClient,
	slug: string,
	options?: ToolSelectionOptions,
) {
	const app = await getAppByUniqueSlug(db, slug);
	if (!app) return null;
	return hydrateAppSurface(db, app, options);
}

/**
 * One app to resolve. Aggregate entries always carry `appId` and resolve by
 * that stable id; `slug` is then only the display name stored beside it. A
 * request without `appId` is a direct lookup by slug (an MCP server loading
 * its own app). `hostOrganizationId` names the organization of the app
 * whose `aggregateApps` holds the entry. Both id entries and slug lookups
 * must pass the aggregate ownership rule when a host is supplied (see
 * {@link aggregateSourceAllowed}). A slug resolves to the host's own app
 * first, otherwise to the only app the host may use.
 */
export type AppSurfaceRequest = {
	slug: string;
	appId?: string;
	hostOrganizationId?: string;
} & ToolSelectionOptions;

/** Result element of {@link getAppsBySlugsWithTools}; `null` = not resolved. */
export type AppSurfaceResult = LoadedAppSurface | null;

/**
 * Batched {@link getAppByUniqueSlugWithTools} — one apps/api invocation for MANY apps.
 *
 * The MCP aggregate rebuild resolves ~40 apps and was issuing one
 * `apps.getBySlugWithTools` per app. Each apps/api invocation pays a cold-isolate
 * startup cost, so that fan-out pushed entries past the per-entry deadline and
 * degraded the surface.
 *
 * The results array is POSITIONALLY parallel to `requests`: index i is the
 * surface for `requests[i]`, and `null` means that slug does not exist, is not
 * allowed for the host, or names several organizations' apps. A caller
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
	if (requests.length === 0) return [];

	// ── apps ──────────────────────────────────────────────────────────────
	// A request with `appId` resolves by id; one without is a slug lookup.
	// Both sets share one statement.
	const slugs = [
		...new Set(requests.filter((r) => !r.appId).map((r) => r.slug)),
	];
	const ids = [
		...new Set(requests.map((r) => r.appId).filter((id): id is string => !!id)),
	];
	const bySlug = slugs.length
		? sql`${apps.slug} = ANY(${pgTextArray(slugs)}::text[])`
		: undefined;
	const byId = ids.length
		? sql`${apps.id} = ANY(${pgTextArray(ids)}::text[])`
		: undefined;
	const matches = or(bySlug, byId);
	// Resolve references directly. Caching arbitrary batches puts primary
	// cache-ledger writes on the discovery path.
	const rows = await db.select().from(apps).where(matches);
	const slugSet = new Set(slugs);
	const idSet = new Set(ids);
	const slugRows = rows.filter((app) => slugSet.has(app.slug));
	const appById = new Map(
		rows.filter((app) => idSet.has(app.id)).map((app) => [app.id, app]),
	);

	// Slugs are unique only inside an organization: the host's own app wins,
	// and without one every app carrying the slug is a candidate.
	const candidatesByRequest = requests.map((request) => {
		if (request.appId) {
			const app = appById.get(request.appId);
			return app ? [app] : [];
		}
		const matching = slugRows.filter((app) => app.slug === request.slug);
		const own = matching.find(
			(app) => app.organizationId === request.hostOrganizationId,
		);
		return own ? [own] : matching;
	});

	// Ownership facts for every source whose target sits outside its host.
	const orgIds = new Set<string>();
	for (const [index, request] of requests.entries()) {
		if (!request.hostOrganizationId) continue;
		for (const target of candidatesByRequest[index] ?? []) {
			if (target.organizationId === request.hostOrganizationId) continue;
			orgIds.add(target.organizationId);
			orgIds.add(request.hostOrganizationId);
		}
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
					sql`${providerInstallations.providerOrganizationId} = ANY(${pgTextArray([...orgIds])}::text[])`,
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
	// never silently re-resolved by its slug. So is a slug that still names
	// several organizations' apps.
	return hydrateAppSurfaces(
		db,
		requests.map((request, index) => {
			const { hostOrganizationId } = request;
			const [target, other] = (candidatesByRequest[index] ?? []).filter((app) =>
				hostOrganizationId
					? aggregateSourceAllowed(
							hostOrganizationId,
							app.organizationId,
							trust,
							providerGrants,
						)
					: !request.appId,
			);
			if (!target || other) return null;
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
	const rows = await db
		.select()
		.from(apps)
		.where(or(eq(apps.primaryDomain, domain), eq(apps.customMcpDomain, domain)))
		.limit(1);
	return rows[0] ?? undefined;
}

/**
 * Create a new app
 */
export async function createApp(
	db: DbClient,
	data: Omit<NewApp, "id" | "createdAt" | "updatedAt">,
) {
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
export async function deleteApp(
	db: DbClient,
	id: string,
	scopeRollback?: {
		aggregatorId: string;
		namespace: string;
		installedScopes: string[];
		previousScopes: string[] | undefined;
	},
): Promise<boolean> {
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
	const matches = aggregateAppEntryMatchesSql({
		appId: target.id,
		slug: target.slug,
	});
	const now = new Date().toISOString();
	const scrub = (key: "aggregateApps" | "inactiveAggregateApps") => {
		const array = aggregateArrayRead(key);
		const filtered = aggregateArrayCollect(array, sql`not ${matches}`);
		const detached = sql`jsonb_set(${apps.metadata}, ARRAY['mcpConfig', ${key}::text], ${filtered})`;
		let metadata = detached;
		if (key === "aggregateApps" && scopeRollback) {
			const path = sql`ARRAY['mcpConfig', 'toolScopes', ${scopeRollback.namespace}::text]`;
			const restored = scopeRollback.previousScopes
				? sql`jsonb_set(${detached}, ${path}, to_jsonb(${pgTextArray(scopeRollback.previousScopes)}::text[]))`
				: sql`${detached} #- ${path}`;
			// Restore only the scope value written by this install and only on
			// the gateway whose link is being removed.
			metadata = sql`CASE WHEN ${apps.id} = ${scopeRollback.aggregatorId}
				AND ${apps.metadata} #> ${path} = to_jsonb(${pgTextArray(scopeRollback.installedScopes)}::text[])
				THEN ${restored} ELSE ${detached} END`;
		}
		return db
			.update(apps)
			.set({
				metadata,
				updatedAt: now,
			})
			.where(
				and(
					eq(apps.organizationId, target.organizationId),
					sql`${apps.id} != ${target.id}`,
					exists(
						db
							.select({ one: sql`1` })
							.from(aggregateArrayRows(array))
							.where(matches),
					),
				),
			);
	};
	await db.batch([
		scrub("aggregateApps"),
		scrub("inactiveAggregateApps"),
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
	if (
		!app.metadata ||
		typeof app.metadata !== "object" ||
		Array.isArray(app.metadata)
	)
		return null;
	return normalizeAppMetadataBooleans(app.metadata as AppMetadata);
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
