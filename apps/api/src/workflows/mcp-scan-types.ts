import type { McpScanResult } from "@tedix/db/queries/catalog/health-metrics";
import type { CatalogToolSource, HealthStatus } from "@tedix/db/schema/catalog";
import type { McpSkillManifest } from "../lib/mcp-client-listing";
import type { McpScanListTruncation } from "./mcp-scan-diagnostics";

/** Minimal app info needed for scanning - keeps step output small */
export interface AppScanInfo {
	id: string;
	name: string;
	baseUrl: string | null;
	mcpEndpointNormalized: string;
	toolSource: CatalogToolSource;
	healthStatus?: HealthStatus | null;
	scanAuthHeaders?: string | null; // Encrypted auth headers (snapshot, may expire)
	scanConnectionId?: string | null; // Vault connection ID for fresh token resolution
	scanConnectionHeader?: string | null;
	scanConnectionTemplate?: string | null;
	scanOrganizationId?: string | null;
	// When set, exchange the vault-resolved `client_id:client_secret` for a fresh
	// Bearer at this OAuth2 token endpoint (client_credentials) before templating.
	scanClientCredentialsTokenUrl?: string | null;
	// Existing protocol feature values (for preserving across failed scans)
	protocolVersion?: string | null;
	supportsResources?: boolean | null;
	supportsPrompts?: boolean | null;
	supportsSampling?: boolean | null;
	supportsRoots?: boolean | null;
}

export type ScanResultWithCompleteness = McpScanResult & {
	httpStatus?: number;
	skills?: McpSkillManifest[];
	listsTruncated?: McpScanListTruncation;
	/** The scan could not run because the app is not configured to be scanned. */
	skipped?: { reason: string };
};
