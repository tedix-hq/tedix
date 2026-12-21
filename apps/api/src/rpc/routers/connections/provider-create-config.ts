import { type ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import { type DiscoveredMcpProvider } from "./provider-mcp-discovery";

export function buildOAuthOutputConfig(
	providerId: string,
	discovered: DiscoveredMcpProvider,
	oauthCredentialProfile: ConnectionCredentialProfile | undefined,
) {
	return {
		id: providerId,
		type: "oauth" as const,
		name: discovered.config.name,
		...(discovered.config.description
			? {
					description: discovered.config.description,
				}
			: {}),
		...(discovered.config.logo
			? {
					logo: discovered.config.logo,
				}
			: {}),
		...(discovered.config.clientId
			? {
					clientId: discovered.config.clientId,
				}
			: {}),
		...(discovered.config.clientSecret
			? {
					clientSecret: discovered.config.clientSecret,
				}
			: {}),
		...(discovered.config.authorizationUrl
			? {
					authorizationUrl: discovered.config.authorizationUrl,
				}
			: {}),
		...(discovered.config.authorizationUrlParams
			? {
					authorizationUrlParams: discovered.config.authorizationUrlParams,
				}
			: {}),
		...(discovered.config.tokenUrl
			? {
					tokenUrl: discovered.config.tokenUrl,
				}
			: {}),
		...(discovered.config.tokenUrlParams
			? {
					tokenUrlParams: discovered.config.tokenUrlParams,
				}
			: {}),
		...(discovered.config.revocationUrl
			? {
					revocationUrl: discovered.config.revocationUrl,
				}
			: {}),
		...(discovered.config.discoveryUrl
			? {
					discoveryUrl: discovered.config.discoveryUrl,
				}
			: {}),
		...(discovered.config.pkce !== undefined
			? {
					pkce: discovered.config.pkce,
				}
			: {}),
		...(discovered.config.defaultScopes
			? {
					defaultScopes: discovered.config.defaultScopes,
				}
			: {}),
		...(discovered.config.defaultRedirectUrl
			? {
					defaultRedirectUrl: discovered.config.defaultRedirectUrl,
				}
			: {}),
		...(discovered.config.callbackDomain
			? {
					callbackDomain: discovered.config.callbackDomain,
				}
			: {}),
		...(discovered.config.accessType
			? {
					accessType: discovered.config.accessType,
				}
			: {}),
		...(discovered.config.prompt
			? {
					prompt: discovered.config.prompt,
				}
			: {}),
		...(discovered.config.useDcr !== undefined
			? {
					useDcr: discovered.config.useDcr,
				}
			: {}),
		...(discovered.config.dcrUrl
			? {
					dcrUrl: discovered.config.dcrUrl,
				}
			: {}),
		...(oauthCredentialProfile
			? {
					credentialProfile: oauthCredentialProfile,
				}
			: {}),
	};
}
