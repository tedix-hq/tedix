/**
 * App Catalog Queries — Create base app from catalog.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/mcp-events";
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { apps } from "../../schema-pg/tables/access";
import type { FirstPartyRelease } from "./catalog-mcp-auth";
import { generateSlug, getCatalogAppById } from "./get-app";
import { syncCatalogToolsToApp } from "./sync-tools-to-app";
import {
	type ConnectionScope,
	catalogAppUsesConnection,
	inferCatalogConnectionScope,
	readAppMcpConfig,
} from "./app-mcp-config";
import type { DbClient as Database } from "../../client";
import { renderableLogoUrl } from "./catalog-assets";
import { catalogAppDescription } from "./catalog-content";

// =============================================================================
// CREATE BASE APP FROM CATALOG (catalog → new platform base app + sync tools)
// =============================================================================

/** A request the catalog entry or target app cannot satisfy. */
export class CreateBaseAppFromCatalogError extends Error {
	constructor(
		readonly code: "NOT_FOUND" | "BAD_REQUEST",
		message: string,
	) {
		super(message);
		this.name = "CreateBaseAppFromCatalogError";
	}
}

export interface CreateBaseAppFromCatalogOptions {
	tenantMcpEndpointRequired?: boolean;
	catalogAppId: string;
	/** Org that will own the base app — defaults to deriving slug from catalog slug */
	organizationId: string;
	/** Override the generated slug. Defaults to catalogApp.slug. */
	slug?: string;
	/** Override name. Defaults to catalogApp.name. */
	name?: string;
	/** Pass through to syncCatalogToolsToApp */
	connectionProviderId?: string;
	connectionScope?: ConnectionScope;
	connectionScopes?: string[];
	firstPartyRelease?: FirstPartyRelease;
	/**
	 * Link this existing base app of `organizationId` instead of creating one,
	 * when no base app is linked to the catalog entry yet. Use it when an
	 * official listing replaces the row a hand-built base app was linked to.
	 */
	adoptBaseAppId?: string;
	dryRun?: boolean;
}

/**
 * Create a platform base app from a catalog entry and immediately sync its tools.
 *
 * Steps:
 * 1. Fetch the catalog app
 * 2. Create the base app (slug = catalogApp.slug)
 * 3. syncCatalogToolsToApp to create/update catalog tools as D1 rows (transport: "mcp")
 *
 * If a base app already exists (same catalogAppId + source_app_id IS NULL), returns
 * it and syncs tools to pick up any new/changed catalog tools.
 */
export async function createBaseAppFromCatalog(
	db: Database,
	options: CreateBaseAppFromCatalogOptions,
) {
	const {
		catalogAppId,
		organizationId,
		slug,
		name,
		connectionProviderId,
		connectionScope,
		connectionScopes,
		dryRun = false,
	} = options;

	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp)
		throw new CreateBaseAppFromCatalogError(
			"NOT_FOUND",
			`Catalog app not found: ${catalogAppId}`,
		);

	const catalogEndpoint =
		catalogApp.mcpEndpointNormalized || catalogApp.baseUrl;

	// Idempotent: return existing base app if already created
	const existing = await db
		.select()
		.from(apps)
		.where(and(eq(apps.catalogAppId, catalogAppId), isNull(apps.sourceAppId)))
		.limit(1);

	let baseApp = existing[0];
	const existingEndpointRequirement = baseApp
		? readAppMcpConfig(baseApp).tenantMcpEndpointRequired === true
		: undefined;
	const tenantMcpEndpointRequired =
		options.tenantMcpEndpointRequired ?? existingEndpointRequirement ?? false;
	if (baseApp && tenantMcpEndpointRequired !== existingEndpointRequirement)
		throw new CreateBaseAppFromCatalogError(
			"BAD_REQUEST",
			"Cannot change endpoint mode on an existing catalog base app",
		);
	const mcpServerUrl = tenantMcpEndpointRequired ? "" : (catalogEndpoint ?? "");
	if (!tenantMcpEndpointRequired && !mcpServerUrl)
		throw new CreateBaseAppFromCatalogError(
			"BAD_REQUEST",
			`Catalog app "${catalogApp.name}" has no MCP endpoint`,
		);
	let created = false;
	let plannedNewBaseApp = false;
	let adoptedOrphan = false;
	let previousCatalogAppId: string | null = null;
	let movedInstalls = 0;

	if (!baseApp && options.adoptBaseAppId) {
		const candidate = (
			await db
				.select()
				.from(apps)
				.where(eq(apps.id, options.adoptBaseAppId))
				.limit(1)
		)[0];
		if (!candidate)
			throw new CreateBaseAppFromCatalogError(
				"NOT_FOUND",
				`Base app not found: ${options.adoptBaseAppId}`,
			);
		if (
			candidate.organizationId !== organizationId ||
			candidate.sourceAppId !== null ||
			hasAggregateApps(candidate)
		)
			throw new CreateBaseAppFromCatalogError(
				"BAD_REQUEST",
				`App ${candidate.slug} is not a base app of organization ${organizationId}`,
			);
		if (tenantMcpEndpointRequired)
			throw new CreateBaseAppFromCatalogError(
				"BAD_REQUEST",
				"An endpoint-free catalog base cannot adopt an app",
			);
		previousCatalogAppId = candidate.catalogAppId;
		if (previousCatalogAppId) {
			const previous = await getCatalogAppById(db, previousCatalogAppId);
			if (previous?.status === "ENABLED" && previous.isDiscoverable)
				throw new CreateBaseAppFromCatalogError(
					"BAD_REQUEST",
					`Base app ${candidate.slug} still serves catalog app ${previous.slug} (${previous.id}); merge that entry into ${catalogAppId} instead`,
				);
		}
		adoptedOrphan = true;
		movedInstalls = await linkBaseApp(db, candidate.id, catalogAppId, dryRun);
		baseApp = { ...candidate, catalogAppId };
	}

	// Orphan adoption: a base app can exist at the target slug with no
	// catalogAppId (e.g. hand-created before the catalog row existed, or a
	// linkage that was never set). Insert would collide on the org+slug
	// unique constraint, so adopt the existing row by linking it instead of
	// treating this as a fresh create.
	if (!baseApp) {
		const appSlugForOrphanLookup =
			slug ||
			catalogApp.slug ||
			generateSlug(catalogApp.name, { baseUrl: mcpServerUrl });
		const orphan = (
			await db
				.select()
				.from(apps)
				.where(
					and(
						eq(apps.organizationId, organizationId),
						eq(apps.slug, appSlugForOrphanLookup),
						isNull(apps.sourceAppId),
						isNull(apps.catalogAppId),
					),
				)
				.limit(1)
		)[0];
		if (orphan) {
			if (tenantMcpEndpointRequired)
				throw new CreateBaseAppFromCatalogError(
					"BAD_REQUEST",
					"Choose an unused app slug for an endpoint-free catalog base",
				);
			adoptedOrphan = true;
			movedInstalls = await linkBaseApp(db, orphan.id, catalogAppId, dryRun);
			baseApp = { ...orphan, catalogAppId };
		}
	}

	const baseMcpConfig = baseApp ? readAppMcpConfig(baseApp) : {};
	// Connection/OAuth catalog apps default their provider id to the catalog
	// slug so synced tools get auth.type:"connection" (else auth:null → 401).
	// Explicit input and any already-stored provider take precedence.
	const effectiveConnectionProviderId = tenantMcpEndpointRequired
		? undefined
		: (connectionProviderId ??
			baseMcpConfig.connectionProviderId ??
			(catalogAppUsesConnection(catalogApp)
				? (catalogApp.slug ?? undefined)
				: undefined));
	const catalogEventCapability =
		catalogApp.mcpMetadata?.capabilities?.extensions?.[MCP_EVENTS_EXTENSION];
	const effectiveConnectionScope = inferCatalogConnectionScope(
		catalogApp,
		connectionScope,
		baseMcpConfig.connectionScope,
	);
	const effectiveConnectionScopes =
		connectionScopes ?? baseMcpConfig.connectionScopes;
	const catalogLogoUrl = renderableLogoUrl(catalogApp.logoUrl);

	if (!baseApp) {
		const appId = crypto.randomUUID();
		const now = new Date().toISOString();
		const appSlug =
			slug ||
			catalogApp.slug ||
			generateSlug(catalogApp.name, { baseUrl: mcpServerUrl });
		const appName = name || catalogApp.name;
		const plannedBaseApp: typeof apps.$inferSelect = {
			id: appId,
			organizationId,
			name: appName,
			slug: appSlug,
			description: catalogAppDescription(catalogApp),
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: "draft",
			primaryDomain: null,
			logoUrl: catalogLogoUrl,
			visibility: "public",
			discoveryStatus: "pending",
			metadata: {
				mcpConfig: {
					authMode: "authenticated",
					autoSync: true,
					...(tenantMcpEndpointRequired
						? { tenantMcpEndpointRequired: true, catalogEventCapability }
						: {}),
					...(effectiveConnectionProviderId
						? { connectionProviderId: effectiveConnectionProviderId }
						: {}),
					connectionScope: effectiveConnectionScope,
					...(effectiveConnectionScopes?.length
						? { connectionScopes: effectiveConnectionScopes }
						: {}),
				},
			},
			gatingMetadata: null,
			upstreamHealth: null,
			sourceAppId: null,
			catalogAppId,
			activeConfigVersionId: null,
			latestConfigVersion: 0,
			extractedAt: null,
			aiSearchSyncedAt: null,
			createdAt: now,
			updatedAt: now,
		};

		if (dryRun) {
			baseApp = plannedBaseApp;
			plannedNewBaseApp = true;
		} else {
			await db.insert(apps).values(plannedBaseApp);

			const rows = await db
				.select()
				.from(apps)
				.where(eq(apps.id, appId))
				.limit(1);
			baseApp = rows[0];
			created = true;
		}
	} else if (!dryRun) {
		const metadata =
			typeof baseApp.metadata === "object" && baseApp.metadata !== null
				? (baseApp.metadata as Record<string, unknown>)
				: {};
		const mcpConfig =
			typeof metadata.mcpConfig === "object" && metadata.mcpConfig !== null
				? (metadata.mcpConfig as Record<string, unknown>)
				: {};
		const storedMcpConfig = { ...(mcpConfig as Record<string, unknown>) };
		delete storedMcpConfig.upstreamMcpUrl;
		const nextMcpConfig = {
			...storedMcpConfig,
			...(tenantMcpEndpointRequired ? { catalogEventCapability } : {}),
			autoSync:
				typeof mcpConfig.autoSync === "boolean" ? mcpConfig.autoSync : true,
			authMode:
				typeof mcpConfig.authMode === "string"
					? mcpConfig.authMode
					: "authenticated",
			...(effectiveConnectionProviderId
				? { connectionProviderId: effectiveConnectionProviderId }
				: {}),
			connectionScope: effectiveConnectionScope,
			...(effectiveConnectionScopes?.length
				? { connectionScopes: effectiveConnectionScopes }
				: {}),
		};
		const nextLogoUrl =
			renderableLogoUrl(baseApp.logoUrl) ?? catalogLogoUrl ?? null;
		const shouldUpdateLogoUrl =
			nextLogoUrl !== null && nextLogoUrl !== baseApp.logoUrl;
		await db
			.update(apps)
			.set({
				metadata: {
					...metadata,
					mcpConfig: nextMcpConfig,
				},
				...(shouldUpdateLogoUrl ? { logoUrl: nextLogoUrl } : {}),
				updatedAt: new Date().toISOString(),
			})
			.where(eq(apps.id, baseApp.id));
		baseApp = {
			...baseApp,
			...(shouldUpdateLogoUrl ? { logoUrl: nextLogoUrl } : {}),
			metadata: {
				...metadata,
				mcpConfig: nextMcpConfig,
			},
		};
	}

	if (!baseApp) throw new Error("Failed to create base app");

	const sync = await syncCatalogToolsToApp(db, {
		firstPartyRelease: options.firstPartyRelease,
		catalogAppId,
		appId: baseApp.id,
		mcpServerUrl,
		connectionProviderId: effectiveConnectionProviderId,
		connectionScope: effectiveConnectionScope,
		connectionScopes: effectiveConnectionScopes,
		dryRun,
		targetAppOverride: dryRun ? baseApp : undefined,
		existingToolsOverride: plannedNewBaseApp ? [] : undefined,
	});

	return {
		app: baseApp,
		created,
		adoptedOrphan,
		previousCatalogAppId,
		movedInstalls,
		sync,
	};
}

/**
 * Link a base app to a catalog entry and move its installs and forks along, in
 * one statement: an install is found again by the entry id, so one left behind
 * would be installed a second time. Returns how many move.
 */
async function linkBaseApp(
	db: Database,
	baseAppId: string,
	catalogAppId: string,
	dryRun: boolean,
) {
	const installs = and(
		eq(apps.sourceAppId, baseAppId),
		isNotNull(apps.catalogAppId),
		ne(apps.catalogAppId, catalogAppId),
	);
	const moving = await db.select({ id: apps.id }).from(apps).where(installs);
	if (!dryRun) {
		await db
			.update(apps)
			.set({ catalogAppId, updatedAt: new Date().toISOString() })
			.where(or(eq(apps.id, baseAppId), installs));
	}
	return moving.length;
}

function hasAggregateApps(app: { metadata?: unknown }): boolean {
	const { aggregateApps } = readAppMcpConfig(app);
	return Array.isArray(aggregateApps) && aggregateApps.length > 0;
}
