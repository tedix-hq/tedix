import type { ToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { eq } from "drizzle-orm";
import { getConnectionProviderByDescopeAppId } from "../connection-providers";
import { catalogTables } from "./catalog-tables";
import { getCatalogMcpTools } from "./catalog-tool-sync";
import { getCatalogAppById } from "./get-app";
import type { SyncCatalogToolsToAppOptions } from "./sync-tools-to-app";
import { CatalogProxyAppToolMutationError } from "./tool-source-policy";
import type { DbClient as Database } from "../../client";
import {
	hasAggregateAppOverlay,
	inferCatalogConnectionScope,
	readAppMcpConfig,
} from "./app-mcp-config";

export async function loadCatalogToolSync(
	db: Database,
	options: SyncCatalogToolsToAppOptions,
) {
	const {
		catalogAppId,
		appId,
		mcpServerUrl: requestedMcpServerUrl,
		connectionProviderId,
		connectionScope,
		connectionScopes,
		writeCapabilityOverrides,
		dryRun,
		targetAppOverride,
		existingToolsOverride,
	} = options;

	const tables = catalogTables(db);
	const { apps, appTools } = tables;
	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp) {
		throw new Error(`Catalog app not found: ${catalogAppId}`);
	}

	if ((targetAppOverride || existingToolsOverride) && !dryRun) {
		throw new Error("Internal sync overrides are only valid for dry runs");
	}

	const targetAppRows = targetAppOverride
		? [targetAppOverride]
		: await db.select().from(apps).where(eq(apps.id, appId)).limit(1);
	const targetApp = targetAppRows[0];
	if (!targetApp) {
		throw new Error(`Base/custom app not found: ${appId}`);
	}
	if (hasAggregateAppOverlay(targetApp)) {
		throw new CatalogProxyAppToolMutationError(
			`Refusing to sync catalog tools into proxy app "${targetApp.name}" (${appId}). ` +
				`Proxy apps must keep zero app_tools rows and inherit tools through mcpConfig.aggregateApps. ` +
				`Sync the platform base app or create an explicit custom fork without aggregateApps.`,
		);
	}
	const targetMcpConfig = readAppMcpConfig(targetApp);
	const tenantMcpEndpointRequired =
		targetMcpConfig.tenantMcpEndpointRequired === true;
	const mcpServerUrl = tenantMcpEndpointRequired ? "" : requestedMcpServerUrl;
	const targetMetadata =
		typeof targetApp.metadata === "object" && targetApp.metadata !== null
			? (targetApp.metadata as Record<string, unknown>)
			: {};
	const targetStoredMcpConfig =
		typeof targetMetadata.mcpConfig === "object" &&
		targetMetadata.mcpConfig !== null
			? (targetMetadata.mcpConfig as Record<string, unknown>)
			: {};
	const effectiveConnectionProviderId =
		connectionProviderId ?? targetMcpConfig.connectionProviderId;
	const effectiveConnectionScope = inferCatalogConnectionScope(
		catalogApp,
		connectionScope,
		targetMcpConfig.connectionScope,
	);
	const effectiveConnectionScopes =
		connectionScopes ?? targetMcpConfig.connectionScopes;
	// Explicit declarations keyed by catalog tool name. The per-call option wins
	// over the declarations stored on the target app.
	const effectiveWriteCapabilityOverrides: Record<string, ToolWriteCapability> =
		{
			...targetMcpConfig.writeCapabilityOverrides,
			...writeCapabilityOverrides,
		};
	const connectionProvider = effectiveConnectionProviderId
		? await getConnectionProviderByDescopeAppId(
				db,
				effectiveConnectionProviderId,
			)
		: undefined;

	const catalogTools = await getCatalogMcpTools(db, catalogAppId, {
		includeRemoved: false,
	});
	const existingTools =
		catalogTools.length === 0
			? []
			: (existingToolsOverride ??
				(await db.select().from(appTools).where(eq(appTools.appId, appId))));

	return {
		tables,
		catalogApp,
		targetApp,
		catalogTools,
		existingTools,
		mcpServerUrl,
		tenantMcpEndpointRequired,
		targetMetadata,
		targetStoredMcpConfig,
		effectiveConnectionProviderId,
		effectiveConnectionScope,
		effectiveConnectionScopes,
		effectiveWriteCapabilityOverrides,
		connectionProvider,
	};
}
