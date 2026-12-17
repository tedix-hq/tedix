import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ConnectionScope } from "./tool-source-policy";

const WRITE_CAPABILITY_RANK: Record<string, number> = {
	read: 0,
	write: 1,
	destructive: 2,
};

/** Undeclared capability is treated as write-capable, like every other gate. */
export function writeCapabilityRank(capability: string | null | undefined) {
	return capability ? (WRITE_CAPABILITY_RANK[capability] ?? 1) : 1;
}

export interface FirstPartyRelease {
	mcpServerUrl: string;
	deployedSha: string;
}

/** Fixed release boundary; tenant host settings cannot extend it. */
export function firstPartyReleaseHost(endpoint: string): string | undefined {
	const url = URL.parse(endpoint);
	if (
		!url ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		url.hash ||
		url.pathname.replace(/\/+$/, "") !== "/mcp"
	)
		return undefined;
	return [
		"builder.tedix.dev",
		"mcp.tedix.dev",
		"tedix-unified.mcp.tedix.dev",
	].includes(url.hostname)
		? url.hostname
		: undefined;
}

export function buildCatalogMcpConnectionAuth(input: {
	connectionProviderId?: string;
	connectionScope: ConnectionScope;
	connectionScopes?: string[];
	credentialProfile?: ConnectionCredentialProfile;
	clientCredentialsTokenUrl?: string | null;
}): ToolConfig["auth"] | undefined {
	if (!input.connectionProviderId) return undefined;

	return {
		type: "connection",
		connectionId: input.connectionProviderId,
		scope: input.connectionScope,
		credentialScope: input.connectionScope,
		...(input.connectionScope === "hybrid"
			? { credentialPreference: "user-first" as const }
			: {}),
		...(input.connectionScopes?.length
			? { scopes: input.connectionScopes }
			: {}),
		...(input.credentialProfile?.authHeader
			? { header: input.credentialProfile.authHeader }
			: {}),
		...(input.credentialProfile?.authTemplate
			? { template: input.credentialProfile.authTemplate }
			: {}),
		...(input.credentialProfile?.authEncoding
			? { encoding: input.credentialProfile.authEncoding }
			: {}),
		...(input.clientCredentialsTokenUrl
			? {
					clientCredentials: {
						tokenUrl: input.clientCredentialsTokenUrl,
					},
				}
			: {}),
	};
}
