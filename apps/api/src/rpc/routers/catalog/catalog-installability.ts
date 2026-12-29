import type { CatalogInstallability } from "@tedix/api-contract/schemas/catalog-apps";
import { hasAggregateAppOverlay } from "./catalog-aggregate-apps";
import type { BaseAppSummary } from "./policy-quality";

export type CatalogInstallabilityApp = {
	status?: string | null;
	connectorType?: string | null;
	baseUrl?: string | null;
	mcpEndpointNormalized?: string | null;
	mcpToolCount?: number | null;
	mcpResourceCount?: number | null;
	mcpPromptCount?: number | null;
	richContent?: { unavailableReason?: string | null } | null;
};

export function calculateCatalogInstallability(
	app: CatalogInstallabilityApp,
	baseApp?: Pick<BaseAppSummary, "metadata"> | null,
	options?: { hasPendingOpenApiInventory: boolean },
): CatalogInstallability {
	const result = installabilityState(
		app,
		baseApp,
		options?.hasPendingOpenApiInventory,
	);
	const note = app.richContent?.unavailableReason;
	return note && !result.installable ? { ...result, note } : result;
}

function installabilityState(
	app: CatalogInstallabilityApp,
	baseApp?: Pick<BaseAppSummary, "metadata"> | null,
	hasPendingOpenApiInventory = false,
): CatalogInstallability {
	const inventoryCount =
		(app.mcpToolCount ?? 0) +
		(app.mcpResourceCount ?? 0) +
		(app.mcpPromptCount ?? 0);
	const hasEndpoint = Boolean(app.mcpEndpointNormalized || app.baseUrl);
	const connectorType = app.connectorType ?? null;
	if (app.status && app.status !== "ENABLED") {
		return {
			installable: false,
			state: "disabled",
			reason: "This catalog entry is not enabled for tenant installation.",
		};
	}
	if (connectorType === "FIRST_PARTY_ECOSYSTEM") {
		return {
			installable: false,
			state: "listing_only",
			reason:
				"This is a first-party directory listing, not a concrete MCP app.",
		};
	}

	// Store-brokered connector (e.g. GitHub's ChatGPT SERVICE connector): the
	// store proxies the OAuth/connection internally and publishes no public MCP
	// endpoint, so it can never be installed through Tedix MCP. Surface it as a
	// distinct, legible state instead of a generic listing so operators know the
	// runnable version is a separate `official` entry (or does not exist).
	if (
		(connectorType === "SERVICE" || connectorType === "NATIVE") &&
		!hasEndpoint &&
		inventoryCount === 0
	) {
		return {
			installable: false,
			state: "service_connector",
			reason:
				"Store-brokered connector with no public MCP endpoint. The runnable version is a separate official MCP entry, if one exists.",
		};
	}
	if (connectorType !== "MCP" && inventoryCount === 0) {
		return {
			installable: false,
			state: "listing_only",
			reason:
				"This store listing has no Tedix MCP tools, resources, or prompts to install.",
		};
	}
	if (!hasEndpoint && inventoryCount === 0 && !hasPendingOpenApiInventory) {
		return {
			installable: false,
			state: "needs_mcp_endpoint",
			reason:
				"This catalog entry has no MCP endpoint or discovered inventory yet.",
		};
	}
	if (!baseApp) {
		return {
			installable: false,
			state: "needs_base_app",
			reason:
				"A platform catalog operator must create or reconcile the base app before tenants can install this entry.",
		};
	}
	if (hasAggregateAppOverlay(baseApp)) {
		return {
			installable: false,
			state: "needs_base_app",
			reason:
				"This catalog entry resolves to a proxy app; tenant installs require a prepared base app.",
		};
	}
	return {
		installable: true,
		state: "installable",
		reason: "This catalog entry has a prepared base app for tenant install.",
	};
}

export function stageData(
	values: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => [key, value == null ? "" : String(value)]),
	);
}

export function summarizeBaseApp(baseApp: BaseAppSummary | null) {
	return baseApp
		? {
				id: baseApp.id,
				slug: baseApp.slug,
				name: baseApp.name,
			}
		: null;
}

export function metadataRecord(metadata: unknown): Record<string, unknown> {
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? {
				...(metadata as Record<string, unknown>),
			}
		: {};
}

export function mcpConfigRecord(
	metadata: Record<string, unknown>,
): Record<string, unknown> {
	const mcpConfig = metadata.mcpConfig;
	return mcpConfig && typeof mcpConfig === "object" && !Array.isArray(mcpConfig)
		? {
				...(mcpConfig as Record<string, unknown>),
			}
		: {};
}
