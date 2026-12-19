import type { ConnectionProviderConfig } from "./connection-providers.ts";

export interface McpConnectionDiscovery {
	mcpEndpointUrl: string;
	/**
	 * RFC 9728 protected-resource metadata URL. Null when the server does not
	 * publish protected-resource metadata and discovery fell back to RFC 8414
	 * authorization-server metadata directly.
	 */
	protectedResourceMetadataUrl: string | null;
	resource: string;
	/**
	 * Issuer-bound credential keying (RFC 9207 / MCP 2026 auth hardening): each
	 * discovered provider becomes a distinct Descope outbound app, and persisted
	 * OAuth tokens are keyed by that outbound `appId` together with the
	 * user/tenant (see fetchToken / fetchTenantToken). Because one outbound app
	 * carries exactly one `authorizationUrl`/`tokenUrl` pair, client credentials
	 * are never reused across authorization servers — this `authorizationServer`
	 * identifier is the validated issuer that app's credentials are bound to.
	 */
	authorizationServer: string;
	authorizationServerMetadataUrl: string;
	authorizationUrl: string;
	tokenUrl: string;
	revocationUrl: string | null;
	registrationMode: "cimd" | "dcr";
	clientIdMetadataDocumentSupported: boolean;
	dcrUrl: string | null;
	scopesSupported: string[];
	authorizationServerScopesSupported: string[];
	codeChallengeMethodsSupported: string[];
	tokenEndpointAuthMethodsSupported: string[];
	/**
	 * RFC 9207: whether the authorization server's RFC 8414 metadata advertises
	 * `authorization_response_iss_parameter_supported: true`. Surfaced from
	 * discovery so authorization-response handlers can enforce
	 * `assertAuthorizationResponseIss` (see `oauth-iss.ts`) with the strict
	 * absent-iss branch. Persisted (phase 1a) alongside the pinned issuer on
	 * `connection_providers.authorization_response_iss_supported` /
	 * `.pinned_issuer` by the apps/api createProviderFromMcp flow.
	 */
	authorizationResponseIssParameterSupported: boolean;
}

export interface DiscoveredMcpConnectionProvider {
	config: ConnectionProviderConfig;
	discovery: McpConnectionDiscovery;
	warnings: string[];
}

export type FetchLike = (
	input: string,
	init?: RequestInit,
) => Promise<Response>;
