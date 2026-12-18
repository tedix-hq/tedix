import { verifyTenantMcpBinding } from "./tenant-mcp-binding";
import { ORPCError } from "@orpc/server";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { syncDeclaredConnectionScopes } from "../../../services/connection-scope-sync";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type {
	InstallTenantMcpAppsInput,
	InstallTenantMcpAppsOutput,
	UninstallTenantMcpAppInput,
	UninstallTenantMcpAppOutput,
} from "@tedix/api-contract/schemas/catalog-install";
import type { McpConfig } from "@tedix/db/schema/apps";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { episodeTraceId } from "../../episode-trace";
import { getAppBySlugForOrg, getCatalogProxyApp } from "@tedix/db/queries/apps";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import { listCatalogApps } from "@tedix/db/queries/catalog/list-apps";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { getTrustedMcpHostAppContext } from "../../mcp-host-context";
import { installFromCatalog } from "@tedix/db/queries/catalog/install";
import { purgeMcpAggregateCache } from "../../../lib/mcp-subscriptions";
import { updateApp } from "@tedix/db/queries/app-records";
import {
	detachAggregateAppEntries,
	mergeNamespaceToolScopes,
	readAggregateApps,
	readNamespaceToolScopes,
	removeNamespaceToolScopes,
	sanitizeNamespace,
	upsertAggregateAppEntry,
} from "./catalog-aggregate-apps";
import {
	calculateCatalogInstallability,
	mcpConfigRecord,
	metadataRecord,
} from "./catalog-installability";
import {
	TenantMcpInstallInput,
	TenantMcpInstallResult,
	getCatalogBaseApp,
	isLocalCatalogOwner,
} from "./policy-quality";
import { tenantConnectionHandoffUrl } from "./tenant-install-handoff";
import { resolveTenantMcpTargetAggregator } from "./tenant-openapi-install";

export async function installTenantMcpAppFromCatalog(
	context: BaseContext,
	input: TenantMcpInstallInput,
): Promise<TenantMcpInstallResult> {
	const { db } = context;
	const {
		catalogAppId,
		catalogAppSlug,
		targetAggregatorSlug,
		slug,
		name,
		description,
		visibility,
		prefix,
		tenantMcpEndpoint,
		connectionProviderId,
		connectionScope,
		connectionScopes,
		organizationQueryParam,
		toolScopes,
		dryRun,
	} = input;
	const {
		appId: hostAppId,
		appOrgId: hostAppOrgId,
		appSlug: hostAppSlug,
	} = getTrustedMcpHostAppContext(context);
	const orgId = hostAppOrgId ?? context.organizationId;
	if (!orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization context required to install a tenant MCP app",
		);
	}
	const catalogApp = catalogAppId
		? await getCatalogAppById(db, catalogAppId)
		: await getCatalogAppBySlug(db, catalogAppSlug as string);
	if (!catalogApp) {
		throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
	}
	const preflightInstallability = calculateCatalogInstallability(catalogApp);
	if (
		preflightInstallability.state === "disabled" ||
		preflightInstallability.state === "listing_only" ||
		preflightInstallability.state === "service_connector" ||
		preflightInstallability.state === "needs_mcp_endpoint"
	) {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			`Catalog app "${catalogApp.name}" is not installable: ${preflightInstallability.reason}`,
		);
	}
	const targetAggregator = await getAppBySlugForOrg(
		db,
		targetAggregatorSlug,
		orgId,
	);
	if (!targetAggregator) {
		throw createError(ErrorCodes.NOT_FOUND, "Target aggregator app not found");
	}
	if (
		hostAppId &&
		targetAggregator.id !== hostAppId &&
		targetAggregator.slug !== hostAppSlug
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Target aggregator must be the MCP host app",
		);
	}
	if (targetAggregator.organizationId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Target aggregator must belong to the caller's organization",
		);
	}
	const baseApp = await getCatalogBaseApp(db, catalogApp.id);
	const materializedBaseApp = false;
	if (!baseApp) {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			`Catalog app "${catalogApp.name}" is not prepared for tenant install. A platform catalog operator must materialize its shared base app first.`,
		);
	}
	const installability = calculateCatalogInstallability(catalogApp, baseApp);
	if (!installability.installable) {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			`Catalog app "${catalogApp.name}" is not installable: ${installability.reason}`,
		);
	}
	const tenantMcpBinding = await verifyTenantMcpBinding(
		context,
		baseApp,
		orgId,
		tenantMcpEndpoint,
		connectionProviderId,
	);
	if (tenantMcpBinding && organizationQueryParam)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The verified MCP endpoint cannot be modified by a query parameter",
		);
	const organization = await getOrganizationById(db, orgId);
	const tenantSuffix =
		organization?.slug ??
		targetAggregator.slug.replace(/-unified$/, "") ??
		orgId.slice(0, 8);
	const proxySlug = (slug ?? `${baseApp.slug}-${tenantSuffix}`).toLowerCase();
	const namespace = prefix ?? sanitizeNamespace(proxySlug);
	const existingProxy = await getCatalogProxyApp(db, {
		organizationId: orgId,
		catalogAppId: catalogApp.id,
		sourceAppId: baseApp.id,
	});
	const existingSlugOwner = await getAppBySlugForOrg(db, proxySlug, orgId);
	if (
		existingSlugOwner &&
		(!existingProxy || existingSlugOwner.id !== existingProxy.id)
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			`App slug "${proxySlug}" already exists`,
		);
	}
	let proxyApp = existingProxy ?? null;
	if ((!proxyApp || tenantMcpBinding) && !dryRun) {
		const result = await installFromCatalog(db, {
			catalogAppId: catalogApp.id,
			organizationId: orgId,
			slug: proxySlug,
			name,
			description,
			visibility,
			tenantMcpBinding,
			connectionProviderId,
			connectionScope,
			connectionScopes,
		});
		proxyApp = result.app ?? null;
	}
	if (!proxyApp && !dryRun) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Failed to create proxy app",
		);
	}
	const proxySummary = {
		id: proxyApp?.id ?? null,
		organizationId: orgId,
		name: proxyApp?.name ?? name ?? catalogApp.name,
		slug: proxyApp?.slug ?? proxySlug,
		visibility: proxyApp?.visibility ?? visibility,
		sourceAppId: baseApp.id,
		catalogAppId: catalogApp.id,
	};
	const connectionSourceConfig = mcpConfigRecord(
		metadataRecord((proxyApp ?? baseApp).metadata),
	);
	const inheritedProviderId =
		typeof connectionSourceConfig.connectionProviderId === "string"
			? connectionSourceConfig.connectionProviderId
			: undefined;
	const inheritedScope =
		connectionSourceConfig.connectionScope === "tenant" ||
		connectionSourceConfig.connectionScope === "user" ||
		connectionSourceConfig.connectionScope === "hybrid"
			? connectionSourceConfig.connectionScope
			: undefined;
	const inheritedScopes = Array.isArray(connectionSourceConfig.connectionScopes)
		? connectionSourceConfig.connectionScopes.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: undefined;
	const effectiveConnectionProviderId =
		connectionProviderId ?? inheritedProviderId;
	const effectiveConnectionScope = connectionScope ?? inheritedScope;
	const effectiveConnectionScopes = connectionScopes ?? inheritedScopes;
	const aggregateEntry = {
		slug: proxySummary.slug,
		...(proxyApp ? { appId: proxyApp.id } : {}),
		prefix: namespace,
		...(organizationQueryParam && organization?.slug
			? {
					forwardedQueryParams: {
						[organizationQueryParam]: organization.slug,
					},
				}
			: {}),
		...(effectiveConnectionProviderId
			? {
					connectionProviderId: effectiveConnectionProviderId,
				}
			: {}),
		...(effectiveConnectionScope
			? {
					connectionScope: effectiveConnectionScope,
				}
			: {}),
		...(effectiveConnectionScopes?.length
			? {
					connectionScopes: effectiveConnectionScopes,
				}
			: {}),
	};
	const metadata = metadataRecord(targetAggregator.metadata);
	const mcpConfig = mcpConfigRecord(metadata);
	// A dry run that would create the proxy has no app id to link yet.
	const { entries: aggregateApps, attached } = proxyApp
		? upsertAggregateAppEntry(readAggregateApps(mcpConfig), {
				...aggregateEntry,
				appId: proxyApp.id,
			})
		: { entries: readAggregateApps(mcpConfig), attached: true };
	const nextMcpConfig: McpConfig = {
		...mcpConfig,
		aggregateApps,
		toolScopes: mergeNamespaceToolScopes(mcpConfig, namespace, toolScopes),
	};
	if (!dryRun) {
		if (proxyApp && connectionProviderId) {
			const proxyMetadata = metadataRecord(proxyApp.metadata);
			const proxyMcpConfig = mcpConfigRecord(proxyMetadata);
			await updateApp(db, proxyApp.id, {
				metadata: {
					...proxyMetadata,
					mcpConfig: {
						...proxyMcpConfig,
						authMode:
							typeof proxyMcpConfig.authMode === "string"
								? proxyMcpConfig.authMode
								: "authenticated",
						connectionProviderId,
						connectionScope:
							connectionScope ??
							(proxyMcpConfig.connectionScope as
								| "tenant"
								| "user"
								| "hybrid"
								| undefined) ??
							"tenant",
						...(connectionScopes?.length
							? {
									connectionScopes,
								}
							: {}),
					},
				},
				updatedAt: new Date().toISOString(),
			});
		}
		await updateApp(db, targetAggregator.id, {
			metadata: {
				...metadata,
				mcpConfig: nextMcpConfig,
			},
			updatedAt: new Date().toISOString(),
		});
		await purgeMcpAggregateCache(context.env, "tenant-catalog-install");
		// Local gateways have no provider-side registration to update.
		if (!isLocalCatalogOwner(context)) {
			await syncDeclaredConnectionScopes({
				db,
				env: context.env,
				config: nextMcpConfig,
				appSlug: targetAggregator.slug,
				syncProviderDefaults: false,
				dryRun: false,
			});
		}
		const serviceBindingTediId =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		const traceId = episodeTraceId(context.headers);
		const mcpExecutionId =
			context.headers.get("X-Tedix-Mcp-Execution-Id") ??
			context.headers.get("x-tedix-mcp-execution-id");
		const mcpToolId =
			context.headers.get("X-Tedix-Mcp-Tool-Id") ??
			context.headers.get("x-tedix-mcp-tool-id");
		const actor =
			context.authType === "service-binding"
				? {
						actorId: serviceBindingTediId ?? "service-binding",
						actorType: serviceBindingTediId
							? ("tedi" as const)
							: ("service" as const),
						actorMetadata: {
							source: context.authType,
							tediId: serviceBindingTediId,
							delegatedBy: "service-binding",
						},
					}
				: auditActor(context);
		await emitAuditEvent(db, {
			organizationId: orgId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "catalog.tenant_mcp_app.installed",
			resourceType: "app",
			resourceId: targetAggregator.id,
			metadata: {
				...actor.actorMetadata,
				catalogAppId: catalogApp.id,
				catalogAppSlug: catalogApp.slug,
				baseAppId: baseApp.id,
				baseAppSlug: baseApp.slug,
				materializedBaseApp,
				proxyAppId: proxyApp?.id,
				proxyAppSlug: proxySummary.slug,
				aggregateEntry,
				toolScopes,
				traceId,
				mcpExecutionId,
				mcpToolId,
				hostAppId,
				hostAppSlug,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
	}

	// Hand-off: installing wires the proxy + provider binding, but an OAuth
	// provider needs a one-time HUMAN consent before its tools resolve a
	// credential — the install cannot mint that (authorization_code requires the
	// resource owner). So an operator that installs an unconnected app leaves a
	// dead namespace with no signal. Detect a missing TENANT credential (for
	// tenant/hybrid-scoped providers) and return the exact hand-off URL: a
	// deep-link to the connections page's Connect button, NOT a pre-minted
	// authorize URL. The button does `sdk.outbound.connect(..., tenantLevel:true)`
	// in the human's session → a TENANT-scoped grant directly; a server-minted
	// mgmt-endpoint URL is user-scoped (tenantId is dropped) and would need a
	// separate promote step. The deep-link IS the button, so it matches exactly.
	let requiresConnection = false;
	let connectUrl: string | null = null;
	let connectionMessage: string | null = null;
	const bindProviderId = aggregateEntry.connectionProviderId;
	const bindScope = aggregateEntry.connectionScope;
	if (bindProviderId && (bindScope === "tenant" || bindScope === "hybrid")) {
		const org = await getOrganizationById(context.db, orgId);
		let tenantConnected = false;
		if (org?.descopeTenantId && context.env.DESCOPE_MANAGEMENT_KEY) {
			try {
				const { getManagementClient } = await import("@tedix/auth/client");
				const { fetchTenantConnectionToken } =
					await import("@tedix/auth/connections");
				const descopeClient = getManagementClient({
					DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
					DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
					DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
				});
				const token = await fetchTenantConnectionToken(
					descopeClient,
					bindProviderId,
					org.descopeTenantId,
				);
				tenantConnected = Boolean(token);
			} catch {
				// Treat a lookup failure as "unknown" — surface the hand-off rather
				// than silently claiming it's connected.
				tenantConnected = false;
			}
		}
		if (!tenantConnected && org?.slug) {
			requiresConnection = true;
			connectUrl = tenantConnectionHandoffUrl({
				environment: context.env.ENVIRONMENT,
				organizationSlug: org.slug,
				providerId: bindProviderId,
			});
			connectionMessage = `${catalogApp.name} is installed but needs a one-time connection before its tools work. Open ${connectUrl} and click Connect under Organization connections to authorize it for this tenant.`;
		}
	}
	return {
		dryRun,
		created: !existingProxy,
		attached,
		requiresConnection,
		connectUrl,
		connectionMessage,
		proxyApp: proxySummary,
		targetAggregator: {
			id: targetAggregator.id,
			slug: targetAggregator.slug,
			organizationId: targetAggregator.organizationId,
		},
		baseApp: {
			id: baseApp.id,
			slug: baseApp.slug,
			name: baseApp.name,
		},
		catalogApp: {
			id: catalogApp.id,
			slug: catalogApp.slug ?? catalogApp.id,
			name: catalogApp.name,
		},
		aggregateEntry,
		toolScopes,
		summary: dryRun
			? `Dry run: would ${existingProxy ? "reuse" : "create"} proxy "${proxySummary.slug}" and ${attached ? "attach it to" : "refresh it in"} "${targetAggregator.slug}".`
			: `${existingProxy ? "Reused" : "Created"} proxy "${proxySummary.slug}" and ${attached ? "attached it to" : "refreshed it in"} "${targetAggregator.slug}".`,
	};
}

function catalogQuerySlug(query: string): string {
	return query
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

type CatalogInstallCandidate = {
	keywordsForDiscovery: string[] | null;
	keywordsForTriggering: string[] | null;
};

/**
 * Prefer an operator-maintained exact catalog alias over broad prose matches.
 * A query such as "outlook" can occur incidentally in many descriptions; the
 * canonical Microsoft entry declares it as a discovery keyword and must win
 * even when the lexical SQL rank places a generic prose hit first.
 */
function selectCatalogInstallCandidate<T extends CatalogInstallCandidate>(
	query: string,
	candidates: readonly T[],
): T | null {
	const normalizedQuery = query.trim().toLowerCase();
	const exactAlias = candidates.find((candidate) =>
		[
			...(candidate.keywordsForDiscovery ?? []),
			...(candidate.keywordsForTriggering ?? []),
		].some((keyword) => keyword.trim().toLowerCase() === normalizedQuery),
	);
	return exactAlias ?? candidates[0] ?? null;
}

async function resolveCatalogInstallQuery(
	db: BaseContext["db"],
	query: string,
) {
	const exact = await getCatalogAppBySlug(db, catalogQuerySlug(query));
	if (exact) return exact;
	const { apps } = await listCatalogApps(db, {
		search: query,
		sortBy: "relevance",
		limit: 25,
		offset: 0,
	});
	return selectCatalogInstallCandidate(query, apps);
}

function installBlockReason(error: unknown): string {
	if (error instanceof ORPCError && error.message.trim()) return error.message;
	console.error("[catalog] Tenant MCP app installation failed", {
		exception: safeExceptionTopology(error),
	});
	return "This catalog app could not be installed.";
}

/**
 * Resolve product-language catalog queries and install every prepared result.
 * Each entry is preflighted before its mutation so an unprepared app produces a
 * precise per-app blocker without preventing independent ready apps.
 */
export async function installTenantMcpAppsFromCatalog(
	context: BaseContext,
	input: InstallTenantMcpAppsInput,
): Promise<InstallTenantMcpAppsOutput> {
	const queries = [
		...new Map(
			input.catalogAppQueries.map((query) => [
				query.trim().toLowerCase(),
				query,
			]),
		).values(),
	];
	const results: InstallTenantMcpAppsOutput["results"] = [];

	for (const query of queries) {
		const catalogApp = await resolveCatalogInstallQuery(context.db, query);
		if (!catalogApp) {
			results.push({
				query,
				status: "not_found",
				catalogAppId: null,
				catalogAppSlug: null,
				catalogAppName: null,
				proxySlug: null,
				requiresConnection: false,
				connectUrl: null,
				reason: `No released catalog app matched "${query}".`,
			});
			continue;
		}

		try {
			const result = await installTenantMcpAppFromCatalog(context, {
				catalogAppId: catalogApp.id,
				targetAggregatorSlug: input.targetAggregatorSlug,
				visibility: "private",
				toolScopes: ["mcp:content.write"],
				dryRun: input.dryRun,
			});
			results.push({
				query,
				status: input.dryRun ? "would_install" : "installed",
				catalogAppId: result.catalogApp.id,
				catalogAppSlug: result.catalogApp.slug,
				catalogAppName: result.catalogApp.name,
				proxySlug: result.proxyApp.slug,
				requiresConnection: result.requiresConnection ?? false,
				connectUrl: result.connectUrl ?? null,
				reason: result.connectionMessage ?? null,
			});
		} catch (error) {
			results.push({
				query,
				status: "blocked",
				catalogAppId: catalogApp.id,
				catalogAppSlug: catalogApp.slug,
				catalogAppName: catalogApp.name,
				proxySlug: null,
				requiresConnection: false,
				connectUrl: null,
				reason: installBlockReason(error),
			});
		}
	}

	const installedCount = results.filter((result) =>
		input.dryRun
			? result.status === "would_install"
			: result.status === "installed",
	).length;
	const blockedCount = results.length - installedCount;
	const action = input.dryRun ? "ready to install" : "installed";
	return {
		dryRun: input.dryRun,
		installedCount,
		blockedCount,
		results,
		summary: `${installedCount} catalog app${installedCount === 1 ? "" : "s"} ${action}; ${blockedCount} blocked or not found.`,
	};
}

export async function uninstallTenantMcpAppFromAggregator(
	context: BaseContext,
	input: UninstallTenantMcpAppInput,
): Promise<UninstallTenantMcpAppOutput> {
	const { orgId, targetAggregator } = await resolveTenantMcpTargetAggregator(
		context,
		input.targetAggregatorSlug,
	);
	const slug = input.slug?.toLowerCase();
	const metadata = metadataRecord(targetAggregator.metadata);
	const mcpConfig = mcpConfigRecord(metadata);
	// Entries link by id: resolve the slug to the org's app first. A slug that
	// names no app detaches nothing.
	const linkedApp = slug
		? await getAppBySlugForOrg(context.db, slug, orgId)
		: null;
	const aggregateApps = readAggregateApps(mcpConfig);
	const { aggregateEntry, remainingAggregateApps } =
		slug && !linkedApp
			? { aggregateEntry: null, remainingAggregateApps: aggregateApps }
			: detachAggregateAppEntries(aggregateApps, {
					appId: linkedApp?.id,
					prefix: input.prefix,
				});
	const scopeKeys = aggregateEntry
		? [
				aggregateEntry.prefix,
				input.prefix,
				sanitizeNamespace(aggregateEntry.slug),
				aggregateEntry.slug,
			].filter((value): value is string => typeof value === "string")
		: [];
	const { toolScopes, removedKeys } =
		input.removeToolScopes && aggregateEntry
			? removeNamespaceToolScopes(mcpConfig, scopeKeys)
			: {
					toolScopes: readNamespaceToolScopes(mcpConfig),
					removedKeys: [],
				};
	if (aggregateEntry && !input.dryRun) {
		await updateApp(context.db, targetAggregator.id, {
			metadata: {
				...metadata,
				mcpConfig: {
					...mcpConfig,
					aggregateApps: remainingAggregateApps,
					toolScopes,
				},
			},
			updatedAt: new Date().toISOString(),
		});
		await purgeMcpAggregateCache(context.env, "tenant-catalog-uninstall");
		const serviceBindingTediId =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		const traceId = episodeTraceId(context.headers);
		const mcpExecutionId =
			context.headers.get("X-Tedix-Mcp-Execution-Id") ??
			context.headers.get("x-tedix-mcp-execution-id");
		const mcpToolId =
			context.headers.get("X-Tedix-Mcp-Tool-Id") ??
			context.headers.get("x-tedix-mcp-tool-id");
		const actor =
			context.authType === "service-binding"
				? {
						actorId: serviceBindingTediId ?? "service-binding",
						actorType: serviceBindingTediId
							? ("tedi" as const)
							: ("service" as const),
						actorMetadata: {
							source: context.authType,
							tediId: serviceBindingTediId,
							delegatedBy: "service-binding",
						},
					}
				: auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: orgId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "catalog.tenant_mcp_app.uninstalled",
			resourceType: "app",
			resourceId: targetAggregator.id,
			metadata: {
				...actor.actorMetadata,
				aggregateEntry,
				removedToolScopeKeys: removedKeys,
				traceId,
				mcpExecutionId,
				mcpToolId,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
	}
	return {
		dryRun: input.dryRun,
		detached: Boolean(aggregateEntry),
		targetAggregator: {
			id: targetAggregator.id,
			slug: targetAggregator.slug,
			organizationId: targetAggregator.organizationId,
		},
		aggregateEntry,
		removedToolScopeKeys: removedKeys,
		remainingAggregateApps,
		summary: aggregateEntry
			? input.dryRun
				? `Dry run: would detach "${aggregateEntry.slug}" from "${targetAggregator.slug}".`
				: `Detached "${aggregateEntry.slug}" from "${targetAggregator.slug}".`
			: `No matching aggregate app was installed on "${targetAggregator.slug}".`,
	};
}
