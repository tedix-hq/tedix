import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import type { AppMetadata as ContractAppMetadata } from "@tedix/api-contract/schemas/app";
import {
	buildTedixMcpResourceUri,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { registerDescopeMcpResource } from "@tedix/auth/aih-client";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type { DbClient } from "@tedix/db/client";
import { getAggregateAppLinkTargets } from "@tedix/db/queries/aggregate-app-links";
import {
	createApp,
	getAppByDomain,
	getAppById,
	getAppMetadataJson,
} from "@tedix/db/queries/app-records";
import { isAggregateSourceAllowed } from "@tedix/db/queries/app-aggregate-sources";
import { getAppBySlug } from "@tedix/db/queries/apps";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { generateAppSlug, isReservedAppSlug } from "../../utils/app";
import { getDomain } from "../../utils/url-processing";
import { requireOrgId } from "../org-scope";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import {
	AUTHZ,
	hasRequiredScope,
	userHoldsPermission,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { normalizeAppMetadata } from "./app-metadata";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { toAppDto } from "./app-dto";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

/**
 * Contract-based create procedure implementation
 * Uses appsContract.create schema enforcement (CreateAppInputSchema)
 */
export const createAppProcedure = authedAppsOs.create
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const orgId = requireOrgId(context);
		const {
			name,
			slug,
			description,
			primaryDomain,
			logoUrl,
			visibility,
			metadata,
		} = input;

		const mcpConfig = metadata && normalizeAppMetadata(metadata).mcpConfig;
		if (mcpConfig?.poppyConnection) {
			await assertTenantMcpConfigAllowed(db, context, orgId, { mcpConfig });
		}

		// Use provided domain or generate a placeholder
		const cleanDomain = primaryDomain ? getDomain(primaryDomain) : null;

		console.log(
			`[Create] Manually creating app: ${name}${cleanDomain ? ` (${cleanDomain})` : ""}`,
		);

		// Auto-generate slug with org prefix to prevent MCP subdomain collisions
		const org = await getOrganizationById(db, orgId);
		const appSlug = slug || generateAppSlug(name, org?.slug ?? undefined);
		// Tenant apps may not claim a platform-routing slug (home/kernel/tedix-unified)
		// — it would shadow the kernel/home aggregate surface. Platform provisioning
		// (provisionAppProcedure) is the only path allowed to create these.
		if (isReservedAppSlug(appSlug)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Slug "${appSlug}" is reserved for platform routing`,
			);
		}
		const existingBySlug = await getAppBySlug(db, appSlug);
		if (existingBySlug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`App with slug "${appSlug}" already exists`,
			);
		}

		// Check if domain is already used (if provided)
		if (cleanDomain) {
			const existingByDomain = await getAppByDomain(db, cleanDomain);
			if (existingByDomain) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`App with domain "${cleanDomain}" already exists`,
				);
			}
		}

		// Create new app
		const app = await createApp(db, {
			organizationId: orgId,
			name,
			slug: appSlug,
			primaryDomain: cleanDomain,
			description: description || null,
			logoUrl:
				logoUrl ||
				(cleanDomain ? `https://logo.clearbit.com/${cleanDomain}` : null),
			visibility: visibility || "private",
			discoveryStatus: cleanDomain ? "discovered" : "pending",
			metadata: metadata
				? normalizeAppMetadata(metadata)
				: {
						manuallyCreated: true,
						createdAt: new Date().toISOString(),
					},
		});

		if (!app) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to create app",
			);
		}

		console.log(`[Create] Created app: ${app.name} (${app.id})`);

		const appMetadata = getAppMetadataJson(app);

		invalidateKernelContextCache(context, app.organizationId, "app.created");
		return toAppDto(app, { metadata: appMetadata ?? null });
	});

/**
 * Pattern presets — soft hints for `provisionAppProcedure`. Caller-supplied
 * `mcpConfig` overrides win, so these are starting points, not contracts.
 */
const MCP_SCOPE_DESCRIPTIONS = {
	...MCP_GRANULAR_CAPABILITY_SCOPES,
} as Record<string, string>;

const PROVISION_PATTERN_DEFAULTS = {
	materialized: {
		authMode: "authenticated" as const,
		// Catalog/provider apps are materialized into app_tools rows. This pattern
		// creates the authenticated shell; catalog sync owns the tool rows.
		codeMode: false,
	},
	customer: {
		authMode: "authenticated" as const,
		codeMode: false,
		toolScopes: {} as Record<string, string[]>,
	},
	aggregator: {
		authMode: "authenticated" as const,
		codeMode: true,
		// Granular namespace defaults are a starting point; previewToolScopes
		// should replace them with exact per-tool mappings.
		toolScopes: {
			admin: ["platform:admin"],
			tedis: ["mcp:tedis.write"],
			apps: ["mcp:apps.write"],
			memory: ["mcp:memory.write"],
			skills: ["mcp:skills.write"],
			content: ["mcp:content.write"],
			catalog: ["mcp:catalog.write"],
			observe: ["mcp:observe.write"],
			messaging: ["mcp:messaging.write"],
		} as Record<string, string[]>,
		scopeDescriptions: MCP_SCOPE_DESCRIPTIONS,
	},
};

/**
 * mcpConfig keys that redirect authentication, token scoping, or the upstream
 * proxy target. A tenant must not set these on their own app — doing so could
 * forward query params/credentials, bind another tenant's project-global
 * connection provider or Descope resource, or point the MCP server at an
 * arbitrary upstream. They are computed/managed by the platform. (Audit #6/#7.)
 */
const TENANT_FORBIDDEN_MCP_KEYS = [
	"inactiveAggregateApps",
	"forwardedQueryParams",
	"connectionProviderId",
	"descopeResourceId",
	"upstreamMcpUrl",
	"tenantMcpEndpointRequired",
	"tenantMcpBinding",
] as const;

/**
 * Guard supplied `mcpConfig` on app create/update.
 *
 * For ALL principals (platform included) this rejects a same-zone
 * `upstreamMcpUrl`: pointing the upstream proxy at another `*.mcp.tedix.dev`
 * app loops the request back into the Worker serving it (hard invariant, see
 * CLAUDE.md "MCP Platform" — use D1 tools or `mcpConfig.connectionLabel`
 * instead). Platform principals are otherwise unrestricted. For tenant
 * callers this additionally:
 *   1. rejects the platform-managed keys above, and
 *   2. constrains `aggregateApps` sources to the caller's own org or the tedix
 *      platform org — mirroring `isPreviewSourceAllowed` in mcp-server.ts so a
 *      tenant cannot aggregate another tenant's app tools.
 *
 * Capability-scope gating (platform:admin excluded from the default profile) is the
 * second line of defense for the tedix-platform source; this check stops the
 * cross-tenant case at write time.
 */
export async function assertTenantMcpConfigAllowed(
	db: DbClient,
	context: BaseContext,
	callerOrgId: string,
	opts: {
		mcpConfig?: Record<string, unknown> | null;
		aggregateApps?: unknown;
	},
): Promise<void> {
	const mc = opts.mcpConfig;
	if (
		mc?.poppyConnection &&
		!isPlatformPrincipal(context) &&
		!(context.authType === "user"
			? userHoldsPermission(context, "integrations:manage") &&
				hasRequiredScope(context, "connections.admin")
			: context.authType === "service-binding"
				? hasScope(context.tediScopes ?? [], "connections.admin")
				: hasRequiredScope(context, "connections.admin"))
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Publishing a Poppy connection allowance requires connection administration authority",
		);
	}

	// UPSTREAM_SAME_ZONE — reject-write for every principal: this config is
	// provably broken at serve time, not a policy preference.
	const upstream = mc && typeof mc === "object" ? mc.upstreamMcpUrl : undefined;
	if (typeof upstream === "string" && upstream.length > 0) {
		let hostname: string | null = null;
		try {
			hostname = new URL(upstream).hostname.toLowerCase();
		} catch {
			hostname = null;
		}
		if (
			hostname &&
			(hostname === "mcp.tedix.dev" || hostname.endsWith(".mcp.tedix.dev"))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`mcpConfig.upstreamMcpUrl points at the same-zone MCP edge (${hostname}) — proxying another *.mcp.tedix.dev app through upstreamMcpUrl loops the request back into this Worker. Use D1 tools or mcpConfig.connectionLabel instead.`,
			);
		}
	}

	if (isPlatformPrincipal(context)) return;

	if (mc && typeof mc === "object") {
		const violated = TENANT_FORBIDDEN_MCP_KEYS.filter(
			(key) => mc[key] !== undefined,
		);
		if (violated.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`These mcpConfig fields are platform-managed and cannot be set by a tenant: ${violated.join(", ")}.`,
			);
		}
	}

	const aggregates =
		opts.aggregateApps ??
		(mc && typeof mc === "object" ? mc.aggregateApps : undefined);
	if (!Array.isArray(aggregates)) return;

	for (const entry of aggregates) {
		const record =
			entry && typeof entry === "object"
				? (entry as Record<string, unknown>)
				: undefined;
		const slug = record?.slug;
		const appId =
			typeof record?.appId === "string" && record.appId.length > 0
				? record.appId
				: undefined;
		if (!appId && (typeof slug !== "string" || slug.length === 0)) continue;

		// The read path resolves an entry by its stable `appId` when present, so
		// that is the link the ownership rule must check.
		const sourceApp = appId
			? await getAppById(db, appId)
			: await getAppBySlug(db, slug as string);
		if (!sourceApp) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				appId
					? `aggregateApps references unknown app id "${appId}".`
					: `aggregateApps references unknown app slug "${slug}".`,
			);
		}
		if (sourceApp.organizationId === callerOrgId) continue;

		if (
			!(await isAggregateSourceAllowed(
				db,
				callerOrgId,
				sourceApp.organizationId,
			))
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`aggregateApps cannot reference app "${appId ?? slug}" outside your organization.`,
			);
		}
	}
}

/**
 * Stamp each caller-supplied aggregate entry with the linked app's stable id
 * and current slug. Apps link by id; the slug is kept for display and for
 * entries written before ids were stored. An entry naming an unknown `appId`
 * is rejected; an unknown slug is left as given (the tenant guard rejects it).
 */
export async function linkAggregateAppEntries<T>(
	db: DbClient,
	entries: T[] | undefined,
): Promise<T[] | undefined> {
	if (!Array.isArray(entries) || entries.length === 0) return entries;
	const field = (entry: unknown, key: "appId" | "slug") => {
		const value =
			entry && typeof entry === "object"
				? (entry as Record<string, unknown>)[key]
				: undefined;
		return typeof value === "string" && value.length > 0 ? value : undefined;
	};
	const targets = await getAggregateAppLinkTargets(db, {
		ids: entries.flatMap((entry) => field(entry, "appId") ?? []),
		slugs: entries.flatMap((entry) =>
			field(entry, "appId") ? [] : (field(entry, "slug") ?? []),
		),
	});
	const byId = new Map(targets.map((target) => [target.id, target]));
	const bySlug = new Map(targets.map((target) => [target.slug, target]));
	return entries.map((entry) => {
		const appId = field(entry, "appId");
		const slug = field(entry, "slug");
		const target = appId
			? byId.get(appId)
			: slug
				? bySlug.get(slug)
				: undefined;
		if (appId && !target)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`aggregateApps references unknown app id "${appId}".`,
			);
		return target ? { ...entry, appId: target.id, slug: target.slug } : entry;
	});
}

/** {@link linkAggregateAppEntries} for both aggregate lists of a metadata patch. */
export async function linkMetadataAggregateApps<T>(
	db: DbClient,
	metadata: T,
): Promise<T> {
	const mcpConfig = (metadata as { mcpConfig?: unknown } | null | undefined)
		?.mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return metadata;
	const config = mcpConfig as {
		aggregateApps?: unknown[];
		inactiveAggregateApps?: unknown[];
	};
	if (
		!Array.isArray(config.aggregateApps) &&
		!Array.isArray(config.inactiveAggregateApps)
	)
		return metadata;
	return {
		...metadata,
		mcpConfig: {
			...config,
			...(Array.isArray(config.aggregateApps)
				? {
						aggregateApps: await linkAggregateAppEntries(
							db,
							config.aggregateApps,
						),
					}
				: {}),
			...(Array.isArray(config.inactiveAggregateApps)
				? {
						inactiveAggregateApps: await linkAggregateAppEntries(
							db,
							config.inactiveAggregateApps,
						),
					}
				: {}),
		},
	};
}

/**
 * Provision an app — D1 row plus optional Descope OAuth Resource registration.
 *
 * Patterns are soft hints; user-supplied `mcpConfig` overrides win. AIH
 * registration is intentionally opt-in so internal platform base apps do not
 * create externally connectable OAuth resources by default. For apps that need
 * their own Tedix-hosted OAuth-protected MCP endpoint, this remains the
 * one-shot replacement for the manual sequence:
 *   1. tedix__create_app
 *   2. POST /v1/mgmt/resource/create  (Descope console)
 *   3. tedix__update_app to backfill descopeResourceId
 */
export const provisionAppProcedure = authedAppsOs.provision
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db, env } = context;
		const orgId = input.organizationId ?? requireOrgId(context);

		// Cross-org provisioning is gated on platform-principal status.
		// Same-org callers always pass; cross-org callers need either the
		// `platform-admin` user role or the `platform:admin` API key scope.
		if (
			input.organizationId &&
			input.organizationId !== context.organizationId &&
			!isPlatformPrincipal(context)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization access denied (cross-org provisioning requires platform-admin authority)",
			);
		}

		const slug = input.slug.toLowerCase();
		const existing = await getAppBySlug(db, slug);
		if (existing) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`App with slug "${slug}" already exists`,
			);
		}

		// Apps link by id: stamp every aggregate entry with its target's appId.
		const inputAggregateApps = await linkAggregateAppEntries(
			db,
			input.aggregateApps,
		);
		const { mcpConfig: inputMcpConfig } = await linkMetadataAggregateApps(db, {
			mcpConfig: input.mcpConfig,
		});

		// Tenant callers cannot set platform-managed mcpConfig keys or aggregate
		// apps outside their org / the tedix platform org. (Audit #6/#7.)
		await assertTenantMcpConfigAllowed(db, context, orgId, {
			mcpConfig: inputMcpConfig as Record<string, unknown> | undefined,
			aggregateApps: inputAggregateApps,
		});

		const pattern = input.pattern ?? "customer";
		const presets = PROVISION_PATTERN_DEFAULTS[pattern];
		const mcpServerUrl = `https://${slug}.mcp.${platformDomain(env)}/mcp`;

		// Hostname follows our standard MCP routing — see docs/engineering/mcp/runtime.md.
		// Custom domains can be set later via update_app.
		// Register Descope AIH MCP server only when explicitly requested, then
		// stamp its id into the D1 row's mcpConfig for first-read consistency.
		let descopeResourceId: string | null = null;
		if (input.registerDescopeAih === true) {
			try {
				const server = await registerDescopeMcpResource(
					{
						DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
					},
					{
						name: input.name,
						description: input.description ?? undefined,
						audienceWhitelist: [buildTedixMcpResourceUri(slug)],
						tags: reconcileTedixMcpOwnershipTags([], { app: slug }),
						// For the aggregator pattern, advertise capability scopes
						// so Descope policies and consent screens see them.
						approvedScopes:
							pattern === "aggregator"
								? {
										connectionsScopes: Object.entries(
											MCP_SCOPE_DESCRIPTIONS,
										).map(([name, description]) => ({
											name,
											description,
											optional: true,
										})),
									}
								: undefined,
					},
				);
				descopeResourceId = server.id;
			} catch (error) {
				console.warn(
					"[Apps] Failed to register Descope AIH MCP server (non-blocking, can backfill via update)",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		// Compose final mcpConfig: pattern defaults < user overrides < computed
		// fields (descopeResourceId, expectedAudience, aggregateApps). Schema
		// defaults (authMode, capabilities, enforcePolicies) get filled in by
		// normalizeAppMetadata downstream.
		const mergedMcpConfig = {
			serverName: input.name,
			...presets,
			...inputMcpConfig,
			expectedAudience: mcpServerUrl,
			...(descopeResourceId ? { descopeResourceId } : {}),
			...(inputAggregateApps && inputAggregateApps.length > 0
				? { aggregateApps: inputAggregateApps }
				: inputMcpConfig?.aggregateApps
					? { aggregateApps: inputMcpConfig.aggregateApps }
					: {}),
		} as ContractAppMetadata["mcpConfig"];

		// Single-source tenant proxies inherit the aggregated base app's logo
		// (which itself came from the catalog), so the proxy AND any Descope
		// connection derived from it are branded instead of blank. Multi-app
		// aggregators keep their own brand logo (set via update_app), so we only
		// auto-inherit for the unambiguous single-aggregate proxy pattern.
		const soleAggregate =
			(inputAggregateApps?.length === 1 ? inputAggregateApps[0] : undefined) ??
			(inputMcpConfig?.aggregateApps?.length === 1
				? inputMcpConfig.aggregateApps[0]
				: undefined);
		const inheritedLogoUrl = soleAggregate?.slug
			? ((await getAppBySlug(db, soleAggregate.slug.toLowerCase()))?.logoUrl ??
				null)
			: null;

		const app = await createApp(db, {
			organizationId: orgId,
			name: input.name,
			slug,
			primaryDomain: null,
			description: input.description ?? null,
			logoUrl: inheritedLogoUrl,
			visibility: "private",
			discoveryStatus: "pending",
			metadata: {
				mcpConfig: mergedMcpConfig as unknown as AppMetadata["mcpConfig"],
			},
		});

		if (!app) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to create app",
			);
		}

		// Audit cross-org provisioning — platform-admin operation, recorded
		// against the TARGET org (where the app landed), not the caller.
		if (orgId !== context.organizationId) {
			const { emitAuditEvent, auditActor } = await import("../audit-helpers");
			const actor = auditActor(context);
			await emitAuditEvent(db, {
				organizationId: orgId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "app.provisioned_cross_org",
				resourceType: "app",
				resourceId: app.id,
				metadata: {
					...actor.actorMetadata,
					slug,
					pattern,
					descopeResourceId,
					callerOrgId: context.organizationId,
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		}

		const appMetadata = getAppMetadataJson(app);
		return {
			app: toAppDto(app, { metadata: appMetadata ?? null }),
			descopeResourceId,
		};
	});
