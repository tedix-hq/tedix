import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/upsert-sync";
import type {
	AppStatus,
	AuthType,
	Category,
	ConnectorType,
	DeveloperType,
	DistributionChannel,
	ReviewStatus,
	Source,
} from "@tedix/db/schema/catalog";
import type {
	ChatGPTActionsLink,
	ChatGPTAppsListEntry,
	RawConnector,
} from "./catalog-sync-formats";

function mapCategory(category: string | null): Category | null {
	if (!category) return null;
	const categoryMap: Record<string, Category> = {
		PRODUCTIVITY: "PRODUCTIVITY",
		DEVELOPER_TOOLS: "DEVELOPER_TOOLS",
		LIFESTYLE: "LIFESTYLE",
		FINANCE: "FINANCE",
		TRAVEL: "TRAVEL",
		DESIGN: "DESIGN",
		EDUCATION: "EDUCATION",
		ENTERTAINMENT: "ENTERTAINMENT",
		SOCIAL: "SOCIAL",
		BUSINESS: "BUSINESS",
		HEALTH: "HEALTH",
		NEWS: "NEWS",
		SHOPPING: "SHOPPING",
		UTILITIES: "UTILITIES",
		COLLABORATION: "COLLABORATION",
		FOOD: "FOOD",
		BUSINESS_AND_ANALYTICS: "BUSINESS_AND_ANALYTICS",
		MESSAGING_AND_SOCIAL: "MESSAGING_AND_SOCIAL",
	};
	return categoryMap[category] || null;
}

function mapConnectorType(type: string): ConnectorType {
	const typeMap: Record<string, ConnectorType> = {
		MCP: "MCP",
		SERVICE: "SERVICE",
		FIRST_PARTY_ECOSYSTEM: "FIRST_PARTY_ECOSYSTEM",
	};
	return typeMap[type] || "MCP";
}

function mapDistributionChannel(
	channel: string | null,
): DistributionChannel | null {
	if (!channel) return null;
	const channelMap: Record<string, DistributionChannel> = {
		ECOSYSTEM_DIRECTORY: "ECOSYSTEM_DIRECTORY",
		DEFAULT_OAI_CATALOG: "DEFAULT_OAI_CATALOG",
		INDIVIDUAL: "INDIVIDUAL",
	};
	return channelMap[channel] || null;
}

function mapDeveloperType(type: string | null): DeveloperType | null {
	if (!type) return null;
	const typeMap: Record<string, DeveloperType> = {
		TRUSTED_PARTNER: "TRUSTED_PARTNER",
		OAI: "OAI",
		THIRD_PARTY: "THIRD_PARTY",
	};
	return typeMap[type] || null;
}

function mapReviewStatus(status: string | null): ReviewStatus | null {
	if (!status) return null;
	const statusMap: Record<string, ReviewStatus> = {
		RELEASED: "RELEASED",
		PENDING: "PENDING",
		REJECTED: "REJECTED",
	};
	return statusMap[status] || null;
}

function mapAppStatus(status: string | null | undefined): AppStatus | null {
	if (!status) return null;
	const normalized = status.trim().toUpperCase();
	if (normalized === "ENABLED") return "ENABLED";
	if (normalized === "DISABLED") return "DISABLED";
	if (normalized === "PENDING") return "PENDING";
	// Private/limited visibility values from source APIs should not be public.
	if (normalized === "ONLY_ME") return "DISABLED";
	return null;
}

function mapAuthTypes(
	supportedAuth: Array<{ type: string }> | null,
): AuthType[] {
	if (!supportedAuth) return [];
	const result: AuthType[] = [];
	for (const auth of supportedAuth) {
		const typeMap: Record<string, AuthType> = {
			OAUTH: "OAUTH",
			NONE: "NONE",
			API_KEY: "API_KEY",
		};
		const mapped = typeMap[auth.type];
		if (mapped) {
			result.push(mapped);
		}
	}
	return result;
}

/**
 * Transform a single ChatGPT connector to common format
 * Note: rawData is omitted to avoid D1 SQLITE_TOOBIG errors
 */
export function transformConnector(
	connector: RawConnector,
): SyncCatalogAppInput {
	const labels = connector.labels || {};

	return {
		source: "chatgpt" as Source,
		sourceAppId: connector.id,
		sourceCreatedAt: connector.created_at ?? null,
		name: connector.name,
		description: connector.description,
		modelDescription: connector.model_description,
		baseUrl: connector.base_url,
		connectorType: mapConnectorType(connector.connector_type),
		distributionChannel: mapDistributionChannel(connector.distribution_channel),
		developerType: mapDeveloperType(connector.developer_type),
		status: mapAppStatus(connector.status),
		category: mapCategory(connector.branding?.category || null),
		developer:
			connector.branding?.developer ||
			connector.app_metadata?.developer ||
			null,
		website: connector.branding?.website,
		privacyPolicy: connector.branding?.privacy_policy,
		termsOfService: connector.branding?.terms_of_service,
		logoUrl: connector.logo_url,
		logoUrlDark: connector.logo_url_dark,
		service: connector.service,
		version: connector.app_metadata?.version || null,
		versionId: connector.app_metadata?.version_id || null,
		versionNotes: connector.app_metadata?.version_notes || null,
		seoDescription: connector.app_metadata?.seo_description || null,
		screenshots: connector.app_metadata?.screenshots || null,
		categories: connector.app_metadata?.categories || null,
		subCategories: connector.app_metadata?.sub_categories || null,
		hasWrites: labels.writes === "true" || labels.consequential === "true",
		hasInteractive: labels.interactive === "true",
		hasFileSearch:
			labels.file_search === "true" || labels.retrievable === "true",
		hasDeepResearch: labels.deep_research === "true",
		hasSync: labels.sync === "true",
		authTypes: mapAuthTypes(connector.supported_auth),
		authRequired:
			(connector.supported_auth?.length ?? 0) > 0 &&
			!connector.supported_auth?.some((a) => a.type === "NONE"),
		reviewStatus: mapReviewStatus(
			connector.app_metadata?.review?.status || null,
		),
		supportsFullActions: connector.supports_full_actions,
		scores: {
			implementsRetrievable:
				connector.conformance?.implements_retrievable ?? null,
			retrievableReason:
				connector.conformance?.reason_if_not_retrievable ?? null,
		},
		safetyStatus: connector.policy_info?.safety_status ?? null,
		isDiscoverable: connector.branding?.is_discoverable_app ?? true,
		keywordsForDiscovery: connector.keywords_for_discovery ?? null,
		keywordsForTriggering: connector.keywords_for_triggering ?? null,
		systemHints: {
			tierLevel: connector.tier_level ?? null,
		},
		// Generate ChatGPT store URL: https://chatgpt.com/apps/{slug}/{connectorId}
		storeUrl: connector.id
			? `https://chatgpt.com/apps/${encodeURIComponent(
					(connector.name || "app")
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, "-")
						.replace(/^-|-$/g, ""),
				)}/${connector.id}`
			: null,
		// Omit rawData to avoid D1 size limits
		rawData: null,
	};
}

/**
 * Transform ChatGPT apps list entry (featured/categorized) to common format
 */
export function transformChatGPTAppsListEntry(
	entry: ChatGPTAppsListEntry,
): SyncCatalogAppInput {
	const labels = entry.labels || {};

	return {
		source: "chatgpt" as Source,
		sourceAppId: entry.id,
		name: entry.name,
		description: entry.description ?? null,
		modelDescription: null,
		baseUrl: null,
		connectorType: mapConnectorType(entry.connector_type || "MCP"),
		distributionChannel: mapDistributionChannel(
			entry.distribution_channel || null,
		),
		developerType: mapDeveloperType(null),
		category: mapCategory(entry.branding?.category || null),
		developer:
			entry.branding?.developer || entry.app_metadata?.developer || null,
		website: entry.branding?.website ?? null,
		privacyPolicy: entry.branding?.privacy_policy ?? null,
		termsOfService: entry.branding?.terms_of_service ?? null,
		logoUrl: entry.logo_url ?? null,
		logoUrlDark: entry.logo_url_dark ?? null,
		version: entry.app_metadata?.version ?? null,
		versionId: entry.app_metadata?.version_id ?? null,
		versionNotes: entry.app_metadata?.version_notes ?? null,
		seoDescription: entry.app_metadata?.seo_description ?? null,
		screenshots: entry.app_metadata?.screenshots ?? null,
		categories: entry.app_metadata?.categories ?? null,
		subCategories: entry.app_metadata?.sub_categories ?? null,
		hasWrites: labels.writes === "true" || labels.consequential === "true",
		hasInteractive: labels.interactive === "true",
		hasFileSearch:
			labels.file_search === "true" || labels.retrievable === "true",
		hasDeepResearch: labels.deep_research === "true",
		hasSync: labels.sync === "true",
		reviewStatus: mapReviewStatus(entry.app_metadata?.review?.status || null),
		rawData: null,
	};
}

/**
 * Transform ChatGPT actions link entry to common format
 */
export function transformChatGPTActionsEntry(
	entry: ChatGPTActionsLink,
): SyncCatalogAppInput {
	const authTypes =
		entry.auth_type === "OAUTH"
			? (["OAUTH"] as AuthType[])
			: entry.auth_type === "API_KEY"
				? (["API_KEY"] as AuthType[])
				: entry.auth_type === "NONE"
					? (["NONE"] as AuthType[])
					: null;

	return {
		source: "chatgpt" as Source,
		sourceAppId: entry.connector_id,
		name: entry.connector_name || entry.name || entry.connector_id,
		description: entry.connector_description ?? null,
		modelDescription: null,
		baseUrl: null,
		connectorType: mapConnectorType(entry.connector_type || "MCP"),
		distributionChannel: mapDistributionChannel(
			entry.connector_distribution_channel || null,
		),
		developerType: mapDeveloperType(null),
		website: null,
		privacyPolicy: null,
		termsOfService: null,
		logoUrl: null,
		logoUrlDark: null,
		hasWrites: (entry.actions?.length ?? 0) > 0,
		hasInteractive: undefined,
		hasFileSearch: undefined,
		hasDeepResearch: undefined,
		hasSync: undefined,
		authTypes,
		authRequired: authTypes ? !authTypes.includes("NONE") : undefined,
		reviewStatus: null,
		supportsFullActions: entry.connector_supports_full_actions ?? null,
		rawData: null,
	};
}
