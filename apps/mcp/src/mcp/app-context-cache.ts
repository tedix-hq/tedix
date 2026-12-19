/**
 * Worker-level app context cache: cached app data shape, preload type and the
 * bounded cache the MCP server factory reads from.
 *
 * @module @tedix/mcp/mcp/app-context-cache
 */
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppCapabilities } from "@tedix/api-contract/schemas/app-capabilities";
import { setBoundedCacheEntry } from "../lib/bounded-cache";
import type {
	AppTool,
	CatalogMcpMetadata,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	CatalogMcpPrompt,
	ServerContext,
} from "./server-context";
import type { McpApp } from "./types";

const DEFAULT_APP_CAPABILITIES: AppCapabilities = {
	checkout: { enabled: false },
	cart: { enabled: false },
	wishlist: { enabled: false },
	compare: { enabled: false },
	map: { enabled: false },
	externalCta: { enabled: true },
};

export interface CachedAppData {
	app: McpApp;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
	metadata: AppMetadata | null;
	capabilities: AppCapabilities;
	organizationId: string | undefined;
	expiresAt: number;
	/** Set on one request's copy only: the tedis it mounted by default. */
	defaultCallableTedis?: ServerContext["defaultCallableTedis"];
}

export const appContextCache = new Map<
	string,
	{ data: CachedAppData; source?: AppContextPreload }
>();
export const CACHE_TTL_MS = 60_000;
const MAX_APP_CONTEXT_CACHE_ENTRIES = 500;

export interface AppContextPreload {
	app: {
		id: string;
		organizationId?: string;
		name: string;
		slug: string;
		domain?: string | null;
		primaryDomain?: string | null;
		description?: string | null;
		logoUrl?: string | null;
		customMcpDomain?: string | null;
		openaiChallengeToken?: string | null;
		openaiAppId?: string | null;
		appStoreStatus?: string | null;
		visibility?: "public" | "private" | "disabled" | null;
		discoveryStatus?: string | null;
		metadata?: AppMetadata | null;
	};
	metadata?: AppMetadata | null;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
}

export function buildCachedAppData(
	source: AppContextPreload,
	expiresAt: number,
): CachedAppData {
	const metadata = source.metadata ?? source.app.metadata ?? null;
	const capabilities: AppCapabilities = {
		...DEFAULT_APP_CAPABILITIES,
		...metadata?.capabilities,
	};

	return {
		app: {
			id: source.app.id,
			organizationId: source.app.organizationId,
			name: source.app.name,
			slug: source.app.slug,
			domain: source.app.primaryDomain ?? source.app.domain ?? null,
			description: source.app.description ?? null,
			logoUrl: source.app.logoUrl ?? null,
			customMcpDomain: source.app.customMcpDomain ?? null,
			openaiChallengeToken: source.app.openaiChallengeToken ?? null,
			openaiAppId: source.app.openaiAppId ?? null,
			appStoreStatus: source.app.appStoreStatus ?? null,
			visibility: source.app.visibility ?? undefined,
			discoveryStatus: source.app.discoveryStatus ?? undefined,
		},
		tools: source.tools,
		catalogMcp: source.catalogMcp ?? null,
		catalogResources: source.catalogResources ?? [],
		catalogResourceTemplates: source.catalogResourceTemplates ?? [],
		catalogPrompts: source.catalogPrompts ?? [],
		metadata,
		capabilities,
		organizationId: source.app.organizationId,
		expiresAt,
	};
}

export function cacheAppContext(
	entry: CachedAppData,
	source?: AppContextPreload,
): CachedAppData {
	setBoundedCacheEntry(
		appContextCache,
		entry.app.id,
		{ data: entry, source },
		MAX_APP_CONTEXT_CACHE_ENTRIES,
	);
	return entry;
}
