import { previewOpenApiImportCatalog } from "./catalog/catalog-integrity-procedures";
import {
	installTenantMcpAppProcedure,
	installTenantMcpAppsProcedure,
	uninstallTenantMcpAppProcedure,
} from "./catalog/tenant-install";
import { tenantCatalogOs } from "./catalog/policy-quality";

export const tenantCatalogContractRouter = tenantCatalogOs.router({
	installTenantMcpApp: installTenantMcpAppProcedure,
	installTenantMcpApps: installTenantMcpAppsProcedure,
	uninstallTenantMcpApp: uninstallTenantMcpAppProcedure,
	previewOpenApiImport: previewOpenApiImportCatalog,
});
