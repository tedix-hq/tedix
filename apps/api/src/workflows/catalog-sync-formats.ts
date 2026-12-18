/** Raw connector format from source API */
export interface RawConnector {
	id: string;
	canonical_connector_id: string | null;
	created_at: string | null;
	connector_type: string;
	name: string;
	description: string | null;
	model_description: string | null;
	service: string | null;
	base_url: string | null;
	supported_auth: Array<{ type: string }> | null;
	labels: Record<string, string> | null;
	status: string;
	branding: {
		category: string | null;
		developer: string;
		website: string | null;
		privacy_policy: string | null;
		terms_of_service: string | null;
		is_discoverable_app: boolean;
	} | null;
	conformance: {
		implements_retrievable: boolean;
		reason_if_not_retrievable: string | null;
	} | null;
	policy_info: {
		safety_status: string | null;
	} | null;
	keywords_for_discovery: string[] | null;
	keywords_for_triggering: string[] | null;
	developer_type: string | null;
	distribution_channel: string | null;
	supports_full_actions: boolean;
	app_metadata: {
		review: { status: string } | null;
		categories: string[] | null;
		sub_categories: string[] | null;
		seo_description: string | null;
		screenshots: string[] | null;
		developer: string | null;
		version: string | null;
		version_id: string | null;
		version_notes: string | null;
	} | null;
	logo_url: string | null;
	logo_url_dark: string | null;
	tier_level: string | null;
	actions: Array<{
		id: string;
		name?: string;
		description?: string;
	}> | null;
}

interface LiveAppsData {
	connectors: RawConnector[];
}

/** Claude extension/server format */
export interface RawClaudeEntry {
	id: string;
	icon_url: string | null;
	upload_date: string | null;
	manifest: {
		name: string;
		display_name?: string;
		description?: string;
		version?: string;
		homepage?: string;
		author?: {
			name?: string;
			url?: string;
		};
		tools?: Array<{
			name: string;
			description?: string;
		}>;
		server?: {
			type?: string;
			mcp_config?: Record<string, unknown>;
			transport?: Array<{ type: string; url?: string }>;
		};
		privacy_policies?: string[];
	};
	download_count?: number;
	is_allowlisted?: boolean;
	is_internal?: boolean;
}

interface ClaudeEntriesData {
	entries: RawClaudeEntry[];
}

export interface ChatGPTAppsListEntry {
	id: string;
	name: string;
	description?: string | null;
	branding?: {
		developer?: string | null;
		website?: string | null;
		privacy_policy?: string | null;
		terms_of_service?: string | null;
		category?: string | null;
		is_discoverable_app?: boolean | null;
	} | null;
	app_metadata?: {
		review?: { status?: string | null } | null;
		categories?: string[] | null;
		sub_categories?: string[] | null;
		seo_description?: string | null;
		screenshots?: string[] | null;
		developer?: string | null;
		version?: string | null;
		version_id?: string | null;
		version_notes?: string | null;
	} | null;
	distribution_channel?: string | null;
	connector_type?: string | null;
	labels?: Record<string, string> | null;
	logo_url?: string | null;
	logo_url_dark?: string | null;
}

interface ChatGPTAppsListData {
	apps: ChatGPTAppsListEntry[];
}

export interface ChatGPTActionsLink {
	id: string;
	created_at?: string | null;
	connector_id: string;
	name?: string | null;
	actions?: string[] | null;
	auth_type?: string | null;
	auth_status?: string | null;
	visibility?: string | null;
	connector_status?: string | null;
	connector_type?: string | null;
	connector_name?: string | null;
	connector_description?: string | null;
	connector_keywords_for_triggering?: string[] | null;
	connector_distribution_channel?: string | null;
	connector_supports_full_actions?: boolean | null;
}

interface ChatGPTActionsData {
	links: ChatGPTActionsLink[];
}

export interface RawClaudeServerEntry {
	server: {
		name?: string;
		title?: string;
		description?: string | null;
		version?: string;
		remotes?: Array<{
			type?: string;
			url?: string;
		}>;
	};
	_meta?: {
		"io.modelcontextprotocol.registry/official"?: {
			status?: string;
			updatedAt?: string;
			publishedAt?: string;
		};
		"com.anthropic.api/mcp-registry"?: {
			uuid?: string;
			type?: string;
			displayName?: string;
			oneLiner?: string;
			iconUrl?: string;
			documentation?: string;
			support?: string;
			privacyPolicy?: string;
			url?: string;
			author?: { name?: string; url?: string };
			slug?: string;
			directoryUrl?: string;
			permissions?: string;
			isAuthless?: boolean;
			toolNames?: string[];
			promptNames?: string[];
			useCases?: string[];
			worksWith?: string[];
			visibility?: string[];
			popularityScore?: number;
			trendingScore?: number;
			rank?: number;
			publishedOn?: string;
			createdOn?: string;
			updatedOn?: string;
			added_at?: string;
			htmlContent?: string;
			heroVideoId?: string;
			heroVideoPreviewLink?: string;
			serverLabel?: string;
			backgroundPattern?: string;
			claudeCodeCopyText?: string;
		};
	};
}

interface ClaudeServersData {
	servers: RawClaudeServerEntry[];
}

export function isChatGPTFormat(data: unknown): data is LiveAppsData {
	return (
		typeof data === "object" &&
		data !== null &&
		"connectors" in data &&
		Array.isArray((data as LiveAppsData).connectors)
	);
}

export function isClaudeFormat(data: unknown): data is ClaudeEntriesData {
	return (
		typeof data === "object" &&
		data !== null &&
		"entries" in data &&
		Array.isArray((data as ClaudeEntriesData).entries)
	);
}

export function isChatGPTAppsListFormat(
	data: unknown,
): data is ChatGPTAppsListData {
	return (
		typeof data === "object" &&
		data !== null &&
		"apps" in data &&
		Array.isArray((data as ChatGPTAppsListData).apps)
	);
}

export function isChatGPTActionsFormat(
	data: unknown,
): data is ChatGPTActionsData {
	return (
		typeof data === "object" &&
		data !== null &&
		"links" in data &&
		Array.isArray((data as ChatGPTActionsData).links)
	);
}

export function isClaudeServersFormat(
	data: unknown,
): data is ClaudeServersData {
	return (
		typeof data === "object" &&
		data !== null &&
		"servers" in data &&
		Array.isArray((data as ClaudeServersData).servers)
	);
}
