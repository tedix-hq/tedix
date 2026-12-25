import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type {
	CatalogMcpMetadata,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	CatalogMcpPrompt,
} from "./mcp/server-context";

/**
 * Resolved app data from API
 */
export interface AppData {
	id: string;
	name: string;
	slug: string;
	domain: string | null;
	organizationId?: string;
	description?: string | null;
	logoUrl?: string | null;
	customMcpDomain?: string | null;
	openaiAppId?: string | null;
	appStoreStatus?: string | null;
	discoveryStatus?: string | null;
	visibility?: "public" | "private" | "disabled" | null;
	openaiChallengeToken?: string | null;
	metadata?: AppMetadata | null;
	/** Slug of the CMS site this app authors. */
	cmsSite?: string | null;
	/** Slug of the owning organization, set when this app mounts other apps. */
	organizationSlug?: string | null;
}

export interface ResolvedApp {
	app: AppData;
	metadata: AppMetadata | null;
	tools: AppTool[];
	catalogMcp?: CatalogMcpMetadata | null;
	catalogResources?: CatalogMcpResource[];
	catalogResourceTemplates?: CatalogMcpResourceTemplate[];
	catalogPrompts?: CatalogMcpPrompt[];
}
