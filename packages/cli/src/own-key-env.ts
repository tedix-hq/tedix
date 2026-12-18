import type { OwnKeyCredential, RelayCredential } from "./own-key-credential";

export function claudeRelayEnv(credential: RelayCredential): NodeJS.ProcessEnv {
	return {
		ANTHROPIC_API_KEY: credential.apiKey,
		ANTHROPIC_BASE_URL: credential.baseUrl.replace(/\/v1\/?$/, ""),
		ANTHROPIC_AUTH_TOKEN: undefined,
		CLAUDE_CODE_USE_BEDROCK: undefined,
		CLAUDE_CODE_USE_VERTEX: undefined,
		CLAUDE_CODE_USE_FOUNDRY: undefined,
	};
}

export function openCodeOwnKeyEnv(
	credential: OwnKeyCredential,
): NodeJS.ProcessEnv {
	if (credential.vendor === "aws-bedrock")
		return openCodeBedrockEnv(credential);
	// The relay serves Gemini API and Azure OpenAI keys as Chat Completions.
	if (
		credential.vendor === "gateway" ||
		credential.vendor === "google" ||
		credential.vendor === "azure-openai"
	)
		return openCodeGatewayEnv(credential);
	const keyName =
		credential.vendor === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
	return {
		[keyName]: credential.apiKey,
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				[credential.vendor]: {
					settings: { baseURL: credential.baseUrl, apiKey: credential.apiKey },
					models: { [credential.model]: { modelID: credential.model } },
				},
			},
		}),
	};
}

export const SETUP_RELAY = {
	baseUrl: "https://gateway-relay.invalid/v1",
	apiKey: "tedix-session-setup",
};

/** Static credentials outrank any AWS profile in the user's OpenCode config. */
function openCodeBedrockEnv(
	credential: Extract<OwnKeyCredential, { vendor: "aws-bedrock" }>,
): NodeJS.ProcessEnv {
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				"amazon-bedrock": {
					settings: {
						region: credential.region,
						credentials: {
							accessKeyId: credential.accessKeyId,
							secretAccessKey: credential.secretAccessKey,
							sessionToken: credential.sessionToken,
							region: credential.region,
						},
					},
				},
			},
		}),
	};
}

/** OpenCode's provider id for a Chat Completions model behind Tedix's relay. */
export const OPENCODE_GATEWAY_PROVIDER = "tedix-gateway";

/** An OpenCode provider that reaches one model through Tedix's relay. */
function openCodeGatewayEnv(credential: RelayCredential): NodeJS.ProcessEnv {
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				[OPENCODE_GATEWAY_PROVIDER]: {
					name: "Tedix gateway",
					package: "@opencode/ai/providers/openai-compatible",
					settings: { baseURL: credential.baseUrl, apiKey: credential.apiKey },
					models: { [credential.model]: { modelID: credential.model } },
				},
			},
		}),
	};
}
