import { verifyTenantMcpBinding } from "./tenant-mcp-binding";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { syncDeclaredConnectionScopes } from "../../../services/connection-scope-sync";
import type { McpConfig } from "@tedix/db/schema/apps";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { episodeTraceId } from "../../episode-trace";
import { getAppBySlugForOrg, getCatalogProxyApp } from "@tedix/db/queries/apps";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTrustedMcpHostAppContext } from "../../mcp-host-context";
import { installFromCatalog } from "@tedix/db/queries/catalog/install";
import { purgeMcpAggregateCache } from "../../../lib/mcp-cache-invalidation";
import { updateApp } from "@tedix/db/queries/app-records";
import { listPendingToolReviewsForApp } from "@tedix/db/queries/tools/app-tools";
import {
	mergeNamespaceToolScopes,
	readAggregateApps,
	sanitizeNamespace,
	upsertAggregateAppEntry,
} from "./catalog-aggregate-apps";
import {
	calculateCatalogInstallability,
	mcpConfigRecord,
	metadataRecord,
} from "./catalog-installability";
import {
	type TenantMcpInstallInput,
	type TenantMcpInstallResult,
	getCatalogBaseApp,
	isLocalCatalogOwner,
} from "./policy-quality";
import { tenantConnectionHandoffUrl } from "./tenant-install-handoff";

export async function installTenantMcpAppFromCatalog(
	context: BaseContext,
	input: TenantMcpInstallInput,
	openApiImport?: { baseAppId: string; newProxyAppId: string },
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
	const checkPendingOpenApiTools =
		openApiImport &&
		catalogApp.toolSource === "openapi" &&
		preflightInstallability.state === "needs_mcp_endpoint";
	if (
		preflightInstallability.state === "disabled" ||
		preflightInstallability.state === "listing_only" ||
		preflightInstallability.state === "service_connector" ||
		(preflightInstallability.state === "needs_mcp_endpoint" &&
			!checkPendingOpenApiTools)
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
	if (
		openApiImport &&
		(baseApp.id !== openApiImport.baseAppId || baseApp.organizationId !== orgId)
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"The catalog entry does not resolve to the imported OpenAPI app",
		);
	}
	// A pending first import can be wired into the tenant gateway, but it
	// remains absent from the catalog snapshot and runnable MCP tool lists.
	const hasPendingOpenApiInventory =
		Boolean(checkPendingOpenApiTools) &&
		(await listPendingToolReviewsForApp(db, baseApp.id, { limit: 1 })).length >
			0;
	const installability = calculateCatalogInstallability(catalogApp, baseApp, {
		hasPendingOpenApiInventory,
	});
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
		organization?.slug ?? targetAggregator.slug.replace(/-unified$/, "");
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
			newAppId: openApiImport?.newProxyAppId,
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
