import { createAzure } from "@ai-sdk/azure";
import type { ProviderBeforeDispatch } from "@tedix/workers-ai/gateway-transport";
import {
	defaultSettingsMiddleware,
	wrapLanguageModel,
	type LanguageModelMiddleware,
} from "ai";
import { gatewayFetch } from "./azure-gateway-request";
import { azureBaseUrl, type AigMetadata, type AzureChatEnv } from "./llm";
import type { ModelRequestTelemetry } from "./model-request-telemetry";

// Responses may normalize omitted strictness into required fields. Preserve the
// tool's declared omission semantics unless it explicitly requests strict mode.
const responsesFunctionStrictness: LanguageModelMiddleware = {
	transformParams: async ({ params }) => ({
		...params,
		tools: params.tools?.map((entry) =>
			entry.type === "function" && entry.strict == null
				? { ...entry, strict: false }
				: entry,
		),
	}),
};

export function azureModel(
	env: AzureChatEnv,
	metadata?: AigMetadata,
	inspectRequest?: (request: ModelRequestTelemetry) => void,
	beforeDispatch?: ProviderBeforeDispatch,
) {
	const responses = createAzure({
		apiKey: "cloudflare-ai-gateway-byok",
		fetch: gatewayFetch(env, metadata, inspectRequest, beforeDispatch),
		baseURL: `${azureBaseUrl(env)}/openai/v1`,
	});
	return {
		responses: (deployment: string) =>
			wrapLanguageModel({
				model: responses.responses(deployment),
				middleware: [
					responsesFunctionStrictness,
					defaultSettingsMiddleware({
						settings: {
							providerOptions: {
								azure: {
									store: false,
									include: ["reasoning.encrypted_content"],
								},
							},
						},
					}),
				],
			}),
	};
}
