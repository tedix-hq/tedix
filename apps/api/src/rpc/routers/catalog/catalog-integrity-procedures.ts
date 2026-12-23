import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";
import { ensurePendingToolReviewApprovals } from "../../../services/tool-review-approvals";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { CatalogProxyAppToolMutationError } from "@tedix/db/queries/catalog/tool-source-policy";
import { getLatestDriftReports } from "@tedix/db/queries/catalog/drift-reports";
import { previewOpenApiToolImport } from "../../../services/openapi-tool-import";
import { propagateTools } from "@tedix/db/queries/catalog/fork-propagation";
import { publishMcpListChangedEventsSoon } from "../../../lib/mcp-cache-invalidation";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import { runCatalogIntegrityMaintenance } from "@tedix/db/queries/catalog/maintenance-reports";
import { syncCatalogToolsToApp } from "@tedix/db/queries/catalog/sync-tools-to-app";
import { tenantCatalogOs, fleetCatalogOs } from "./policy-quality";
import {
	queueOpenApiSyncWorkflow,
	requireOpenApiImportAccess,
} from "./catalog-openapi-sync";
import { CATALOG_APP_INVENTORY_METHODS } from "./install-scan";
import { propagationChangedAppIds } from "./upstream-catalog-scan";

// =============================================================================
// DRIFT REPORTS
// =============================================================================

export const getDriftReportsCatalog = fleetCatalogOs.getDriftReports
	.use(withAuthorization("apps:read", "catalog:manage"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const reports = await getLatestDriftReports(db, {
			catalogAppId: input.catalogAppId,
		});
		return {
			reports: reports.map((r) => ({
				id: r.id,
				catalogAppId: r.catalogAppId,
				catalogAppName: r.catalogAppName,
				addedTools: r.addedTools,
				removedTools: r.removedTools,
				changedTools: r.changedTools,
				summary: r.summary,
				checkedAt: r.checkedAt,
				resolvedAt: r.resolvedAt ?? null,
			})),
		};
	});

export const checkIntegrityCatalog = fleetCatalogOs.checkIntegrity
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		if (input.apply) {
			requireCatalogOperatorAccess(context);
		}
		return runCatalogIntegrityMaintenance(context.db, input);
	});

// =============================================================================
// TEMPLATE PROPAGATION
// =============================================================================

/**
 * Catalog-driven app_tools rewrites can add/remove/change tool rows, the
 * derived ui:// widget resources, and prompt-type rows in one pass, so
 * affected apps get all three list_changed notifications.
 */

/**
 * Propagate tools from a base app to explicit custom forks.
 * POST /catalog/propagate-tools
 *
 * NOTE: Do not target tenant/project proxy apps. Proxies keep zero app_tools rows
 * and inherit through aggregateApps.
 */
export const propagateToolsCatalog = fleetCatalogOs.propagateTools
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		const { sourceAppId, appIds, applyTypes, preserveFields, dryRun } = input;
		let result: Awaited<ReturnType<typeof propagateTools>>;
		try {
			result = await propagateTools(db, {
				sourceAppId,
				appIds,
				applyTypes,
				preserveFields,
				dryRun,
			});
		} catch (error) {
			if (error instanceof CatalogProxyAppToolMutationError) {
				throw createError(ErrorCodes.PRECONDITION_FAILED, error.message);
			}
			throw error;
		}
		const changedAppIds = propagationChangedAppIds(result);
		if (changedAppIds.length > 0) {
			publishMcpListChangedEventsSoon(
				context.waitUntil,
				context.env,
				{
					apps: await listMcpInventoryApps(db, changedAppIds),
				},
				CATALOG_APP_INVENTORY_METHODS,
			);
		}
		return result;
	});

// =============================================================================
// FORK CATALOG TOOLS (catalog → base/custom app tool rows)
// =============================================================================

export const syncCatalogToolsToAppCatalog = fleetCatalogOs.syncCatalogToolsToApp
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		try {
			const result = await syncCatalogToolsToApp(db, input);
			if (!result.dryRun) {
				await ensurePendingToolReviewApprovals(db, {
					organizationId: result.organizationId,
					appId: result.appId,
					appName: result.appName,
				});
				publishMcpListChangedEventsSoon(
					context.waitUntil,
					context.env,
					{
						apps: await listMcpInventoryApps(db, [result.appId]),
					},
					CATALOG_APP_INVENTORY_METHODS,
				);
			}
			return result;
		} catch (error) {
			if (error instanceof CatalogProxyAppToolMutationError) {
				throw createError(ErrorCodes.PRECONDITION_FAILED, error.message);
			}
			throw error;
		}
	});

// =============================================================================
// OPENAPI IMPORT (catalog-owned REST projection)
// =============================================================================

export const previewOpenApiImportCatalog = tenantCatalogOs.previewOpenApiImport
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		await requireOpenApiImportAccess(context, input);
		return previewOpenApiToolImport(context.db, {
			...input,
			dryRun: true,
		});
	});

export const runOpenApiImportCatalog = fleetCatalogOs.runOpenApiImport
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		await requireOpenApiImportAccess(context, input);
		return queueOpenApiSyncWorkflow(context, input);
	});
