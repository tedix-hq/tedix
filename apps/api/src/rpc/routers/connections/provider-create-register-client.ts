import { type DiscoveredMcpProvider } from "./provider-create-discover";
import {
	DESCOPE_OUTBOUND_CALLBACK_DOMAIN,
	registerMcpOAuthClientForDescope,
} from "./provider-registration";

/**
 * Register the upstream OAuth client directly and return the static-client
 * config to store in Descope, plus the same config without the client secret.
 */
export async function registerDirectOAuthClient<
	TConfig extends { clientSecret?: string },
>(input: {
	dcrUrl: string;
	name: string;
	discovered: DiscoveredMcpProvider;
	outputConfig: TConfig;
}) {
	const dcrClient = await registerMcpOAuthClientForDescope({
		dcrUrl: input.dcrUrl,
		name: input.name,
		tokenEndpointAuthMethodsSupported:
			input.discovered.discovery.tokenEndpointAuthMethodsSupported,
	});
	const replacementConfig = {
		...input.outputConfig,
		clientId: dcrClient.clientId,
		...(dcrClient.clientSecret
			? {
					clientSecret: dcrClient.clientSecret,
				}
			: {}),
		callbackDomain: DESCOPE_OUTBOUND_CALLBACK_DOMAIN,
		useDcr: false,
	};
	const { clientSecret: _clientSecret, ...redactedConfig } = replacementConfig;
	return { replacementConfig, redactedConfig };
}
