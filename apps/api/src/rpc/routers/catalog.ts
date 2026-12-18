import { importCatalogSnapshot } from "./catalog/snapshot-import";
/**
 * catalog router composition.
 * Capability handlers and shared policy live in ./catalog/.
 */
import { getCategoriesRoute, listRoute } from "./catalog/catalog-browse";
import { getBySlugRoute } from "./catalog/catalog-detail";
import {
	getHealthSummaryRoute,
	getStatsRoute,
	getSyncLogsRoute,
} from "./catalog/catalog-fleet-reads";
import {
	syncClaudeRegistryCatalog,
	triggerSyncCatalog,
} from "./catalog/discovery-sync";
import { copyCompletedCatalogHistoryProcedure } from "./catalog/history-archive";
import { createTenantOpenApiMcpAppProcedure } from "./catalog/catalog-governance-helpers";
import {
	checkIntegrityCatalog,
	propagateToolsCatalog,
	runOpenApiImportCatalog,
	syncCatalogToolsToAppCatalog,
} from "./catalog/catalog-integrity-procedures";
import { triggerToolTestCatalog } from "./catalog/catalog-tool-tests";
import {
	backfillToolProvenanceCatalog,
	getAppChangelogRoute,
	getDriftReportsRoute,
	getRecentChangesRoute,
	getToolTestStatsRoute,
	getToolTestsRoute,
} from "./catalog/quality-governance";
import { catalogOs } from "./catalog/policy-quality";
import {
	generatedTenantOpenApiProviderId,
	openApiSyncMetadataFromInput,
	parseOpenApiSpecText,
	tenantOpenApiConnectionProviderPlan,
	tenantOpenApiImportInput,
} from "./catalog/tenant-openapi-install";
import {
	deleteCatalogAppProcedure,
	mergeCatalogAppsProcedure,
	reassignCatalogPlainSlugProcedure,
	updateCatalogAppProcedure,
	updateCatalogStoreListingProcedure,
} from "./catalog/source-administration";
import { createFromEndpointCatalog } from "./catalog/source-import";
import {
	createBaseAppFromCatalogProcedure,
	reconcileCatalogAppProcedure,
} from "./catalog/source-reconciliation";
import {
	installFromCatalogProcedure,
	setScanConnectionCatalog,
	triggerScanCatalog,
} from "./catalog/tenant-install";

// =============================================================================
// ROUTER EXPORT
// =============================================================================

/**
 * Contract-based router using os.router() pattern
 */
export const catalogContractRouter = catalogOs.router({
	importSnapshot: importCatalogSnapshot,
	list: listRoute,
	getBySlug: getBySlugRoute,
	getCategories: getCategoriesRoute,
	getStats: getStatsRoute,
	getHealthSummary: getHealthSummaryRoute,
	getSyncLogs: getSyncLogsRoute,
	copyCompletedHistory: copyCompletedCatalogHistoryProcedure,
	triggerSync: triggerSyncCatalog,
	syncClaudeRegistry: syncClaudeRegistryCatalog,
	setScanConnection: setScanConnectionCatalog,
	triggerScan: triggerScanCatalog,
	// Install from catalog
	installFromCatalog: installFromCatalogProcedure,
	createTenantOpenApiMcpApp: createTenantOpenApiMcpAppProcedure,
	// Changelog endpoints
	getAppChangelog: getAppChangelogRoute,
	getRecentChanges: getRecentChangesRoute,
	// Tool testing endpoints
	triggerToolTest: triggerToolTestCatalog,
	getToolTests: getToolTestsRoute,
	getToolTestStats: getToolTestStatsRoute,
	// Drift reports
	getDriftReports: getDriftReportsRoute,
	backfillToolProvenance: backfillToolProvenanceCatalog,
	checkIntegrity: checkIntegrityCatalog,
	// Template propagation
	propagateTools: propagateToolsCatalog,
	// Catalog → base/custom app tool sync
	syncCatalogToolsToApp: syncCatalogToolsToAppCatalog,
	// OpenAPI → app tools
	runOpenApiImport: runOpenApiImportCatalog,
	// End-to-end catalog lifecycle
	reconcileApp: reconcileCatalogAppProcedure,
	// Create platform base app from catalog (create + sync in one step)
	createBaseAppFromCatalog: createBaseAppFromCatalogProcedure,
	// Create from MCP endpoint
	createFromEndpoint: createFromEndpointCatalog,
	// Update / Delete
	updateApp: updateCatalogAppProcedure,
	updateStoreListing: updateCatalogStoreListingProcedure,
	deleteApp: deleteCatalogAppProcedure,
	mergeApps: mergeCatalogAppsProcedure,
	reassignPlainSlug: reassignCatalogPlainSlugProcedure,
});

// =============================================================================
// TYPE EXPORTS
// =============================================================================

// =============================================================================
// TYPE EXPORTS
// =============================================================================

export const catalogRouterTestInternals = {
	generatedTenantOpenApiProviderId,
	openApiSyncMetadataFromInput,
	parseOpenApiSpecText,
	tenantOpenApiConnectionProviderPlan,
	tenantOpenApiImportInput,
};
