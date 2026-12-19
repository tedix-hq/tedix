import {
	type TenantMcpBinding,
	TenantMcpBindingSchema,
} from "@tedix/api-contract/schemas/tenant-mcp-binding";
import {
	TOOL_WRITE_CAPABILITY_VALUES,
	type ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { CatalogApp } from "../../schema/catalog";

export type ConnectionScope = "tenant" | "user" | "hybrid";

interface AppMcpConfigLike {
	tenantMcpEndpointRequired?: boolean;
	tenantMcpBinding?: TenantMcpBinding;
	autoSync?: boolean;
	connectionProviderId?: string;
	connectionScope?: ConnectionScope;
	connectionScopes?: string[];
	writeCapabilityOverrides?: Record<string, ToolWriteCapability>;
	aggregateApps?: unknown[];
}

/**
 * Operator-declared write capabilities keyed by tool name, stored on the app's
 * `mcpConfig.writeCapabilityOverrides`. This is the remediation for upstream
 * MCP servers that send no classifying annotations: the catalog sync refuses
 * to create an UNDECLARED row, so someone declares the capability here.
 */
function readWriteCapabilityOverrides(
	mcpConfig: Record<string, unknown>,
): Record<string, ToolWriteCapability> | undefined {
	const raw = mcpConfig.writeCapabilityOverrides;
	if (!isRecord(raw)) return undefined;
	const entries = Object.entries(raw).filter(
		(entry): entry is [string, ToolWriteCapability] =>
			TOOL_WRITE_CAPABILITY_VALUES.includes(entry[1] as ToolWriteCapability),
	);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function readAppMcpConfig(app: {
	metadata?: unknown;
}): AppMcpConfigLike {
	const metadata = (() => {
		if (typeof app.metadata === "string") {
			try {
				const parsed = JSON.parse(app.metadata);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: {};
			} catch {
				return {};
			}
		}
		return typeof app.metadata === "object" && app.metadata !== null
			? (app.metadata as Record<string, unknown>)
			: {};
	})();
	const mcpConfig =
		typeof metadata.mcpConfig === "object" && metadata.mcpConfig !== null
			? (metadata.mcpConfig as Record<string, unknown>)
			: {};
	return {
		tenantMcpEndpointRequired: mcpConfig.tenantMcpEndpointRequired === true,
		tenantMcpBinding: TenantMcpBindingSchema.safeParse(
			mcpConfig.tenantMcpBinding,
		).data,
		autoSync:
			typeof mcpConfig.autoSync === "boolean" ? mcpConfig.autoSync : undefined,
		connectionProviderId:
			typeof mcpConfig.connectionProviderId === "string"
				? mcpConfig.connectionProviderId
				: undefined,
		connectionScope:
			mcpConfig.connectionScope === "user" ||
			mcpConfig.connectionScope === "tenant" ||
			mcpConfig.connectionScope === "hybrid"
				? mcpConfig.connectionScope
				: undefined,
		connectionScopes: Array.isArray(mcpConfig.connectionScopes)
			? mcpConfig.connectionScopes.filter(
					(scope): scope is string => typeof scope === "string",
				)
			: undefined,
		writeCapabilityOverrides: readWriteCapabilityOverrides(mcpConfig),
		aggregateApps: Array.isArray(mcpConfig.aggregateApps)
			? mcpConfig.aggregateApps
			: undefined,
	};
}

export function hasAggregateAppOverlay(app: { metadata?: unknown }): boolean {
	const mcpConfig = readAppMcpConfig(app);
	return Boolean(mcpConfig.aggregateApps && mcpConfig.aggregateApps.length > 0);
}

export function inferCatalogConnectionScope(
	catalogApp: Pick<CatalogApp, "authTypes">,
	explicitScope?: ConnectionScope,
	fallbackScope?: ConnectionScope,
): ConnectionScope {
	if (explicitScope) return explicitScope;
	if (fallbackScope) return fallbackScope;
	const authTypes = new Set(
		(catalogApp.authTypes ?? []).map((type) => type.toUpperCase()),
	);
	return authTypes.has("OAUTH") ? "hybrid" : "tenant";
}

/**
 * Whether a catalog app authenticates via a stored connection (OAuth or API
 * key). Such apps MUST carry a connectionProviderId so synced tools get
 * `auth.type:"connection"` — without it every tool is auth-less and all
 * upstream calls 401. The provider id is deterministic (= catalog slug, the
 * same id createProviderFromMcp pins), so it's a safe default when the caller
 * doesn't pass one explicitly.
 */
export function catalogAppUsesConnection(
	catalogApp: Pick<CatalogApp, "authTypes">,
): boolean {
	const authTypes = new Set(
		(catalogApp.authTypes ?? []).map((type) => type.toUpperCase()),
	);
	return authTypes.has("OAUTH") || authTypes.has("API_KEY");
}
