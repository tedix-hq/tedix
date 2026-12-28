import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import { withAuthorization } from "../../orpc-authorization";
import {
	syncCatalogMcpPrompts,
	syncCatalogMcpResourceTemplates,
	syncCatalogMcpResources,
} from "@tedix/db/queries/catalog/catalog-surface-sync";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { publishMcpCatalogInventoryEvents } from "../../../lib/mcp-subscription-events";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import { syncCatalogAppFromStore } from "@tedix/db/queries/catalog/upsert-sync";
import { toJsonRecord } from "@tedix/db/utils/json";
import { updateCatalogAppHealthMetrics } from "@tedix/db/queries/catalog/catalog-health-apps";
import { fleetCatalogOs } from "./policy-quality";
import { normalizeMcpInputSchema } from "@tedix/api-contract/utils/normalize-tool-schema";
import { importCatalogDefinitions } from "./source-import-definitions";
import { prepareCatalogEndpointScan } from "./source-import-endpoint";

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
			return importCatalogDefinitions(input, context);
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
			connectionId,
			connectionHeader,
			connectionTemplate,
		} = input;
		const { fetchFn, authHeaders } = await prepareCatalogEndpointScan(
			mcpEndpointUrl,
			input,
			context,
		);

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
					inputSchema: normalizeMcpInputSchema(t.inputSchema),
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
