import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { ErrorCodes, createError } from "../../orpc";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
	updateCatalogAppScanConnection,
} from "@tedix/db/queries/catalog/get-app";
import {
	getCatalogAppsNeedingScan,
	getCatalogScanBacklogSummary,
} from "@tedix/db/queries/catalog/catalog-scan-backlog";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getAppById } from "@tedix/db/queries/app-records";
import { installFromCatalog } from "@tedix/db/queries/catalog/install";
import { InstallTenantMcpAppInputSchema } from "@tedix/api-contract/schemas/catalog-install";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import {
	browseCatalogOs,
	tenantCatalogOs,
	fleetCatalogOs,
	getCatalogBaseApp,
} from "./policy-quality";
import { calculateCatalogInstallability } from "./catalog-installability";
import { installTenantMcpAppFromCatalog } from "./catalog-install";
import { installTenantMcpAppsFromCatalog } from "./catalog-batch-install";
import { uninstallTenantMcpAppFromAggregator } from "./catalog-uninstall";
import { verifyTenantMcpBinding } from "./tenant-mcp-binding";

/**
 * Trigger MCP scan workflow
 * POST /catalog/scan
 */
/**
 * Bind a catalog app's scanner to a connection provider + org credential.
 *
 * Without this, an auth-gated upstream is scanned anonymously: `tools/list`
 * 401s, so the catalog holds only registry-derived tool NAMES with empty
 * inputSchemas — and every tedi consuming that app has to guess call shapes.
 * `resolveVaultToken()` in McpScanWorkflow already knows how to borrow a Token
 * Vault credential; it just needs these two columns populated.
 */
export const setScanConnectionCatalog = fleetCatalogOs.setScanConnection
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;

		// `app_catalog` is global: this makes a shared row scan with ONE org's
		// credential, so it is a platform decision, not a tenant one.
		if (!isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Binding a catalog scanner to an organization credential requires platform-admin authority",
			);
		}
		if (!input.catalogAppId && !input.catalogAppSlug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Provide catalogAppId or catalogAppSlug",
			);
		}
		const catalogApp = input.catalogAppId
			? await getCatalogAppById(db, input.catalogAppId)
			: await getCatalogAppBySlug(db, input.catalogAppSlug as string);
		if (!catalogApp) {
			throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
		}
		if (!catalogApp.slug) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Catalog app must have a slug before configuring scan credentials",
			);
		}
		const org = await getOrganizationById(db, input.organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}
		const connectionHeader = input.connectionHeader ?? "Authorization";
		const connectionTemplate = input.connectionTemplate ?? "Bearer {token}";
		await updateCatalogAppScanConnection(db, catalogApp.id, {
			connectionId: input.connectionId,
			connectionHeader,
			connectionTemplate,
			organizationId: input.organizationId,
		});
		const actor = auditActor(context);
		await emitAuditEvent(db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "catalog.scan_connection_bound",
			resourceType: "catalog_app",
			resourceId: catalogApp.id,
			metadata: {
				...actor.actorMetadata,
				catalogAppSlug: catalogApp.slug,
				connectionId: input.connectionId,
				connectionHeader,
				connectionTemplate,
				organizationSlug: org.slug,
			},
		});
		return {
			updated: true,
			catalogAppId: catalogApp.id,
			catalogAppSlug: catalogApp.slug,
			connectionId: input.connectionId,
			organizationId: input.organizationId,
			connectionHeader,
			connectionTemplate,
		};
	});

export const triggerScanCatalog = fleetCatalogOs.triggerScan
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db, env } = context;
		const { limit, maxAgeHours, catalogAppIds } = input;
		if (catalogAppIds && catalogAppIds.length > 0) {
			try {
				const workflow = (
					env as {
						MCP_SCAN_WORKFLOW?: Workflow;
					}
				).MCP_SCAN_WORKFLOW;
				if (!workflow) {
					console.warn("[Catalog] MCP_SCAN_WORKFLOW binding not available");
					return {
						success: false,
						appsQueued: 0,
						workflowInstanceId: undefined,
						message:
							"Scans did not start because the scan workflow is unavailable. Contact an operator to configure it and retry.",
					};
				}
				const instance = await workflow.create({
					params: {
						limit: Math.max(limit, catalogAppIds.length),
						maxAgeHours,
						catalogAppIds,
					},
				});
				console.log(
					`[Catalog] MCP scan workflow started: ${instance.id} for ${catalogAppIds.length} targeted apps`,
				);
				return {
					success: true,
					appsQueued: catalogAppIds.length,
					workflowInstanceId: instance.id,
					message: `MCP scan workflow started for ${catalogAppIds.length} apps`,
				};
			} catch (error) {
				console.error("[Catalog] Failed to start MCP scan workflow:", error);
				return {
					success: false,
					appsQueued: 0,
					workflowInstanceId: undefined,
					message: "Scans did not start. Please retry or contact an operator.",
				};
			}
		}

		// Get apps needing scans
		const appsNeedingScan = await getCatalogAppsNeedingScan(db, {
			limit,
			maxAgeHours,
			catalogAppIds,
		});
		if (appsNeedingScan.length === 0) {
			const scanBacklog = await getCatalogScanBacklogSummary(db, {
				maxAgeHours,
			});
			return {
				success: true,
				appsQueued: 0,
				workflowInstanceId: undefined,
				message: `No actionable apps need scans at this time; ${scanBacklog.skippedRequiresAuth} auth-gated and ${scanBacklog.skippedBlocked} blocked app(s) are intentionally skipped until their weekly cadence or auth state changes`,
			};
		}

		// Trigger the MCP Scan Workflow
		try {
			// Note: This binding may not exist yet - it's optional
			const workflow = (
				env as {
					MCP_SCAN_WORKFLOW?: Workflow;
				}
			).MCP_SCAN_WORKFLOW;
			if (!workflow) {
				console.warn("[Catalog] MCP_SCAN_WORKFLOW binding not available");
				return {
					success: false,
					appsQueued: 0,
					workflowInstanceId: undefined,
					message:
						"Scans did not start because the scan workflow is unavailable. Contact an operator to configure it and retry.",
				};
			}
			const instance = await workflow.create({
				params: {
					limit: appsNeedingScan.length,
					maxAgeHours,
					catalogAppIds: appsNeedingScan.map((app) => app.id),
				},
			});
			console.log(
				`[Catalog] MCP scan workflow started: ${instance.id} for ${appsNeedingScan.length} apps`,
			);
			return {
				success: true,
				appsQueued: appsNeedingScan.length,
				workflowInstanceId: instance.id,
				message: `MCP scan workflow started for ${appsNeedingScan.length} apps`,
			};
		} catch (error) {
			console.error("[Catalog] Failed to start MCP scan workflow:", error);
			return {
				success: false,
				appsQueued: 0,
				workflowInstanceId: undefined,
				message: "Scans did not start. Please retry or contact an operator.",
			};
		}
	});

// =============================================================================
// INSTALL FROM CATALOG PROCEDURE
// =============================================================================

/**
 * Install a catalog app as a personalized org-owned zero-tool proxy app.
 * POST /catalog/apps/:catalogAppId/install
 */

// =============================================================================
// INSTALL FROM CATALOG PROCEDURE
// =============================================================================

/**
 * Install a catalog app as a personalized org-owned zero-tool proxy app.
 * POST /catalog/apps/:catalogAppId/install
 */
export const installFromCatalogProcedure = browseCatalogOs.installFromCatalog
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			catalogAppId,
			slug,
			name,
			description,
			visibility,
			tenantMcpEndpoint,
			connectionProviderId,
			connectionScope,
			connectionScopes,
		} = input;
		if (!context.organizationId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Organization context required to install a catalog app",
			});
		}
		const catalogApp = await getCatalogAppById(db, catalogAppId);
		if (!catalogApp) {
			throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
		}
		const baseApp = await getCatalogBaseApp(db, catalogApp.id);
		const installability = calculateCatalogInstallability(catalogApp, baseApp);
		if (!installability.installable) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Catalog app "${catalogApp.name}" is not installable: ${installability.reason}`,
			);
		}
		// An installed app is only usable once it is in the org's unified
		// gateway, so attach it there whenever the org has one.
		const gateway = (
			await getOrganizationAggregatorGateways(db, [context.organizationId])
		).get(context.organizationId);
		if (gateway) {
			const tenantInput = InstallTenantMcpAppInputSchema.safeParse({
				catalogAppId,
				targetAggregatorSlug: gateway.slug,
				slug,
				name,
				description,
				visibility,
				tenantMcpEndpoint,
				connectionProviderId,
				connectionScope,
				connectionScopes,
				dryRun: false,
			});
			if (!tenantInput.success) {
				const issue = tenantInput.error.issues[0];
				const path = issue?.path.join(".");
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Invalid install request${path ? ` at ${path}` : ""}: ${issue?.message ?? "does not match the install schema"}`,
				);
			}
			const installed = await installTenantMcpAppFromCatalog(
				context,
				tenantInput.data,
			);
			const proxyApp = installed.proxyApp.id
				? await getAppById(db, installed.proxyApp.id)
				: null;
			if (!proxyApp) {
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Failed to create app from catalog entry",
				});
			}
			console.log(
				`[Catalog] ${installed.summary} (catalog ${installed.catalogApp.id})`,
			);
			return {
				app: installedAppSummary(proxyApp),
				catalogAppId: installed.catalogApp.id,
				catalogAppName: installed.catalogApp.name,
			};
		}
		const tenantMcpBinding = baseApp
			? await verifyTenantMcpBinding(
					context,
					baseApp,
					context.organizationId,
					tenantMcpEndpoint,
					connectionProviderId,
				)
			: undefined;
		const result = await installFromCatalog(db, {
			catalogAppId,
			organizationId: context.organizationId,
			slug,
			name,
			description,
			visibility,
			tenantMcpBinding,
			connectionProviderId,
			connectionScope,
			connectionScopes,
		});
		const app = result.app;
		if (!app) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Failed to create app from catalog entry",
			});
		}
		console.log(
			`[Catalog] Installed proxy app ${app.id} (${app.slug}) from catalog ${result.catalogAppId} via base app ${result.sourceAppSlug} (${result.sourceAppId})`,
		);
		return {
			app: installedAppSummary(app),
			catalogAppId: result.catalogAppId,
			catalogAppName: result.catalogAppName,
		};
	});

function installedAppSummary(
	app: NonNullable<Awaited<ReturnType<typeof getAppById>>>,
) {
	return {
		id: app.id,
		organizationId: app.organizationId,
		name: app.name,
		slug: app.slug,
		description: app.description ?? null,
		logoUrl: app.logoUrl ?? null,
		visibility: app.visibility ?? null,
		discoveryStatus: app.discoveryStatus ?? null,
		createdAt: app.createdAt ?? null,
		updatedAt: app.updatedAt ?? null,
	};
}

export const installTenantMcpAppProcedure = tenantCatalogOs.installTenantMcpApp
	.use(withAuthorization(["apps:create", "apps:update"], "apps:write"))
	.handler(async ({ input, context }) => {
		return installTenantMcpAppFromCatalog(context, input);
	});

export const installTenantMcpAppsProcedure =
	tenantCatalogOs.installTenantMcpApps
		.use(withAuthorization(["apps:create", "apps:update"], "apps:write"))
		.handler(async ({ input, context }) => {
			return installTenantMcpAppsFromCatalog(context, input);
		});

export const uninstallTenantMcpAppProcedure =
	tenantCatalogOs.uninstallTenantMcpApp
		.use(AUTHZ.appsWrite)
		.handler(async ({ input, context }) => {
			return uninstallTenantMcpAppFromAggregator(context, input);
		});
