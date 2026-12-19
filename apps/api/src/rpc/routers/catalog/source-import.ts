import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/app-mcp-config";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import { withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { validateUrl } from "@tedix/ssrf-guard";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import {
	syncCatalogMcpPrompts,
	syncCatalogMcpResourceTemplates,
	syncCatalogMcpResources,
} from "@tedix/db/queries/catalog/catalog-surface-sync";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { publishMcpCatalogInventoryEvents } from "../../../lib/mcp-subscriptions";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import {
	createCatalogScanFetch,
	externalCatalogScanHeaders,
	resolveCatalogBuilderSite,
} from "../../../lib/catalog-internal-scan";
import { syncCatalogAppFromStore } from "@tedix/db/queries/catalog/upsert-sync";
import { toJsonRecord } from "@tedix/db/utils/json";
import { updateCatalogAppHealthMetrics } from "@tedix/db/queries/catalog/catalog-health-apps";
import { fleetCatalogOs } from "./policy-quality";
import { normalizeToolJsonSchema } from "./catalog-openapi-sync";

/**
 * Create an official catalog listing from an MCP scan or supplied definitions.
 * POST /catalog/create-from-endpoint
 */

export const createFromEndpointCatalog = fleetCatalogOs.createFromEndpoint
	.use(withAuthorization("apps:create", "catalog:manage"))
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		if (!input.mcpEndpointUrl) {
			const name = input.name?.trim();
			if (!name || !input.definitions) {
				throw baseErrorConstructors.BAD_REQUEST({
					message: "Supply an upstream URL or a listing name and definitions",
				});
			}
			const { id, tools, events } = input.definitions;
			const result = await syncCatalogAppFromStore(
				db,
				{
					source: "official",
					sourceAppId: id,
					name,
					description: input.description,
					category: input.category,
					developer: input.developer,
					website: input.website,
					logoUrl: input.logoUrl,
					connectorType: "MCP",
					distributionChannel: "INDIVIDUAL",
					developerType: "THIRD_PARTY",
					status: "ENABLED",
					reviewStatus: "RELEASED",
					authTypes: [input.authType],
					rawData: { definitionImport: true },
					mcpMetadata: {
						capabilities: {
							...(tools.length ? { tools: {} } : {}),
							...(events.length
								? { extensions: { [MCP_EVENTS_EXTENSION]: { events } } }
								: {}),
						},
					},
				},
				{ definitionImport: true, assetBaseUrl: context.env.ASSETS_URL },
			);
			if (!result) {
				throw baseErrorConstructors.CONFLICT({
					message: "The definition ID is unavailable for this catalog listing",
				});
			}
			await syncCatalogMcpTools(db, result.app.id, tools);
			// Metadata and tools are written separately, so a concurrent reimport
			// of the same ID can interleave. Publish only if the stored set is
			// exactly what this caller submitted; otherwise reject so the caller
			// retries rather than receiving success for a mixed set.
			const { getCatalogMcpTools } =
				await import("@tedix/db/queries/catalog/catalog-tool-sync");
			const [stored, storedTools] = await Promise.all([
				getCatalogAppById(db, result.app.id),
				getCatalogMcpTools(db, result.app.id, { includeRemoved: false }),
			]);
			const storedExtension = stored?.mcpMetadata?.capabilities?.extensions?.[
				MCP_EVENTS_EXTENSION
			] as { events?: unknown } | undefined;
			const storedEvents = storedExtension?.events ?? [];
			const sameTools =
				storedTools.length === tools.length &&
				storedTools.every((row) => tools.some((t) => t.name === row.toolName));
			if (
				!sameTools ||
				// JSONB reorders object keys, so compare structurally; round-trip the
				// submitted events so dropped `undefined` members match storage.
				stableStringify(storedEvents) !==
					stableStringify(JSON.parse(JSON.stringify(events)))
			) {
				throw baseErrorConstructors.CONFLICT({
					message:
						"Another import of this definition ID changed the listing; retry",
				});
			}
			return {
				catalogApp: {
					id: result.app.id,
					slug: result.app.slug,
					name,
					mcpEndpointNormalized: null,
				},
				created: result.created,
				toolsDiscovered: tools.length,
				signInRequiredToolsDiscovered: tools.filter(
					(tool) => readMcpToolSignInRequired(tool._meta) === true,
				).length,
				eventsImported: events.length,
				resourcesDiscovered: 0,
				promptsDiscovered: 0,
				transport: null,
				serverName: null,
				serverVersion: null,
				healthStatus: "unknown",
				connectTimeMs: null,
			};
		}

		const { connectMcpServer } = await import("../../../lib/mcp-client-scan");
		const { insertCatalogHealthHistory } =
			await import("@tedix/db/queries/catalog/health-history");
		const {
			mcpEndpointUrl,
			name,
			description,
			category,
			developer,
			website,
			logoUrl,
			authType,
			authHeaders: rawAuthHeaders,
			connectionId,
			connectionHeader,
			connectionTemplate,
		} = input;
		// Tedix-served MCP endpoints (`builder.tedix.dev/mcp`, tenant
		// `{slug}.mcp.tedix.dev`) are legitimate catalog sources; local names and
		// private/loopback/metadata IPs in every textual form are not.
		if (
			validateUrl(mcpEndpointUrl, { allowHttp: true, allowTedixHosts: true })
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Private or loopback URLs are not allowed",
			);
		}

		const fetchFn = createCatalogScanFetch(mcpEndpointUrl, context.env, () =>
			resolveCatalogBuilderSite(db, { organizationId: context.organizationId }),
		);
		let authHeaders = fetchFn
			? undefined
			: externalCatalogScanHeaders(
					rawAuthHeaders,
					context.env.PLATFORM_SERVICE_TOKEN,
				);
		// Resolve the caller's credential, then the tenant credential.
		if (!fetchFn && connectionId && !authHeaders && context.organizationId) {
			let resolvedToken: string | undefined;
			let resolvedVia = "";
			if (context.env.DESCOPE_MANAGEMENT_KEY) {
				const { getManagementClient } = await import("@tedix/auth/client");
				const { fetchConnectionToken, fetchTenantConnectionToken } =
					await import("@tedix/auth/connections");
				const { getOrganizationById } =
					await import("@tedix/db/queries/organizations/records");
				const descopeClient = getManagementClient({
					DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
					DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
					DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
				});
				const callerUserId = context.user?.sub;
				if (callerUserId) {
					try {
						const userResult = await fetchConnectionToken(
							descopeClient,
							connectionId,
							callerUserId,
						);
						if (userResult?.accessToken) {
							resolvedToken = userResult.accessToken;
							resolvedVia = "descope-user";
						}
					} catch {
						/* non-fatal */
					}
				}
				if (!resolvedToken) {
					const org = await getOrganizationById(db, context.organizationId);
					if (org?.descopeTenantId) {
						try {
							const tenantResult = await fetchTenantConnectionToken(
								descopeClient,
								connectionId,
								org.descopeTenantId,
							);
							if (tenantResult?.accessToken) {
								resolvedToken = tenantResult.accessToken;
								resolvedVia = "descope-tenant";
							}
						} catch {
							/* non-fatal */
						}
					}
				}
			}
			if (resolvedToken) {
				const header = connectionHeader || "Authorization";
				const template = connectionTemplate || "{token}";
				authHeaders = externalCatalogScanHeaders(
					{ [header]: template.replace("{token}", resolvedToken) },
					context.env.PLATFORM_SERVICE_TOKEN,
				);
				console.log(
					`[Catalog] Resolved connectionId="${connectionId}" via ${resolvedVia}, header=${header}`,
				);
			} else {
				console.error(
					`[Catalog] connectionId="${connectionId}" not found. orgId=${context.organizationId}, userId=${context.user?.sub ?? "none"}, authType=${context.authType}`,
				);
				throw createError(
					ErrorCodes.NOT_FOUND,
					`No connection found for "${connectionId}" in org ${context.organizationId}. Store it via connections API. (authType=${context.authType}, userId=${context.user?.sub ?? "none"})`,
				);
			}
		}

		const connectionResult = await connectMcpServer(mcpEndpointUrl, {
			timeout: 30000,
			fetchFn,
			headers: authHeaders,
		});

		// Allow auth-required results — we still create the catalog entry
		const isUnreachable =
			!connectionResult.success &&
			!connectionResult.requiresAuth &&
			!connectionResult.serverInfo;
		if (isUnreachable) {
			throw baseErrorConstructors.BAD_GATEWAY({
				message: `Failed to connect to MCP server at ${mcpEndpointUrl}: ${connectionResult.error || "Unknown error"}`,
			});
		}
		const serverInfo = connectionResult.serverInfo;
		const serverName = name || serverInfo?.name || "Unknown MCP Server";
		const now = new Date().toISOString();

		// 2. Upsert via syncCatalogAppFromStore (handles dedup by endpoint hash)
		const syncResult = await syncCatalogAppFromStore(
			db,
			{
				source: "official",
				sourceAppId: mcpEndpointUrl,
				name: serverName,
				description: description || serverInfo?.instructions || undefined,
				modelDescription: serverInfo?.instructions || undefined,
				baseUrl: mcpEndpointUrl,
				connectorType: "MCP",
				distributionChannel: "INDIVIDUAL",
				developerType: "THIRD_PARTY",
				status: "ENABLED",
				category: category || undefined,
				developer: developer || undefined,
				website: website || undefined,
				logoUrl: logoUrl || undefined,
				isDiscoverable: true,
				reviewStatus: "RELEASED",
				authTypes: authType ? [authType] : ["NONE"],
				version: serverInfo?.version || undefined,
				rawData: toJsonRecord({
					serverInfo: {
						name: serverInfo?.name,
						version: serverInfo?.version,
						protocolVersion: serverInfo?.protocolVersion,
						capabilities: serverInfo?.capabilities,
					},
					submittedAt: now,
					submittedBy: context.user?.sub || "system",
				}),
			},
			{ assetBaseUrl: context.env.ASSETS_URL },
		);
		if (!syncResult) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Failed to create catalog entry",
			});
		}
		const catalogApp = syncResult.app;

		// 3. Sync discovered MCP tools
		const tools = serverInfo?.tools || [];
		const toolsComplete =
			serverInfo != null && !serverInfo.listsTruncated?.tools;
		if (toolsComplete) {
			await syncCatalogMcpTools(
				db,
				catalogApp.id,
				tools.map((t) => ({
					name: t.name,
					description: t.description,
					inputSchema: normalizeToolJsonSchema(t.inputSchema),
					annotations: t.annotations,
					_meta: t._meta,
				})),
			);
		}
		if (serverInfo) {
			const resourceSync = await syncCatalogMcpResources(
				db,
				catalogApp.id,
				serverInfo.resources?.map((resource) => ({
					...resource,
					_meta:
						resource._meta === undefined
							? undefined
							: toJsonRecord(resource._meta),
				})) ?? [],
			);
			const templateSync = await syncCatalogMcpResourceTemplates(
				db,
				catalogApp.id,
				serverInfo.resourceTemplates?.map((template) => ({
					...template,
					_meta:
						template._meta === undefined
							? undefined
							: toJsonRecord(template._meta),
				})) ?? [],
			);
			const promptSync = await syncCatalogMcpPrompts(
				db,
				catalogApp.id,
				serverInfo.prompts ?? [],
			);
			context.waitUntil?.(
				publishMcpCatalogInventoryEvents({
					db,
					env: context.env,
					catalogAppId: catalogApp.id,
					resourceListChanged:
						resourceSync.added > 0 ||
						resourceSync.updated > 0 ||
						resourceSync.removed > 0 ||
						templateSync.added > 0 ||
						templateSync.updated > 0 ||
						templateSync.removed > 0,
					promptListChanged:
						promptSync.added > 0 ||
						promptSync.updated > 0 ||
						promptSync.removed > 0,
				}),
			);
		}

		// 5. Determine health status
		type HealthStatus =
			| "healthy"
			| "degraded"
			| "unhealthy"
			| "requires_auth"
			| "blocked"
			| "unsupported"
			| "unknown";
		const healthStatus: HealthStatus = connectionResult.success
			? connectionResult.partialAuth
				? "requires_auth"
				: "healthy"
			: connectionResult.requiresAuth
				? "requires_auth"
				: "unhealthy";

		// 6. Build scan result and update health metrics + history
		const scanResult = {
			checkedAt: now,
			status: healthStatus,
			connectTimeMs: connectionResult.connectTimeMs,
			totalTimeMs: connectionResult.totalTimeMs,
			transportUsed: connectionResult.transport,
			serverVersion: serverInfo?.version,
			toolCount: toolsComplete ? tools.length : undefined,
			resourceCount: serverInfo?.resources?.length || 0,
			promptCount: serverInfo?.prompts?.length || 0,
			errorMessage: connectionResult.error,
			authState: connectionResult.requiresAuth
				? ("required" as const)
				: ("none" as const),
			capabilities: serverInfo?.capabilities as
				| Record<string, unknown>
				| undefined,
			instructions: serverInfo?.instructions,
		};
		await updateCatalogAppHealthMetrics(db, catalogApp.id, scanResult);
		await insertCatalogHealthHistory(db, {
			catalogAppId: catalogApp.id,
			checkedAt: now,
			status: healthStatus,
			connectTimeMs: connectionResult.connectTimeMs,
			totalTimeMs: connectionResult.totalTimeMs,
			transportUsed: connectionResult.transport,
			serverVersion: serverInfo?.version ?? null,
			toolCount: toolsComplete ? tools.length : null,
			resourceCount: serverInfo?.resources?.length || 0,
			promptCount: serverInfo?.prompts?.length || 0,
			errorMessage: connectionResult.error ?? null,
			authState: connectionResult.requiresAuth ? "required" : "none",
		});

		// 7. Persist encrypted auth headers for periodic re-scans
		if (authHeaders && Object.keys(authHeaders).length > 0) {
			const masterKey = context.env.SECRETS_MASTER_KEY;
			if (masterKey) {
				const { encryptCatalogAppSecret } =
					await import("@tedix/db/utils/secrets-encryption");
				const encrypted = await encryptCatalogAppSecret(
					masterKey,
					catalogApp.id,
					JSON.stringify(authHeaders),
				);
				const { updateCatalogAppScanAuth } =
					await import("@tedix/db/queries/catalog/get-app");
				await updateCatalogAppScanAuth(db, catalogApp.id, encrypted);
			}
		}

		// 8. Persist vault connection reference for fresh token resolution during periodic scans.
		// This survives token expiry — the scan workflow resolves a fresh token each time.
		if (!fetchFn && connectionId && context.organizationId) {
			const { updateCatalogAppScanConnection } =
				await import("@tedix/db/queries/catalog/get-app");
			await updateCatalogAppScanConnection(db, catalogApp.id, {
				connectionId,
				connectionHeader: connectionHeader || "Authorization",
				connectionTemplate: connectionTemplate || "{token}",
				organizationId: context.organizationId,
			});
		}
		return {
			catalogApp: {
				id: catalogApp.id,
				slug: catalogApp.slug,
				name: catalogApp.name,
				mcpEndpointNormalized: catalogApp.mcpEndpointNormalized,
			},
			created: syncResult.created,
			toolsDiscovered: tools.length,
			signInRequiredToolsDiscovered: toolsComplete
				? tools.filter((tool) => readMcpToolSignInRequired(tool._meta) === true)
						.length
				: null,
			resourcesDiscovered: serverInfo?.resources?.length || 0,
			promptsDiscovered: serverInfo?.prompts?.length || 0,
			transport: connectionResult.transport,
			serverName: serverInfo?.name || null,
			serverVersion: serverInfo?.version || null,
			healthStatus,
			connectTimeMs: connectionResult.connectTimeMs,
		};
	});
