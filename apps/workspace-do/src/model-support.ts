import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { LocalModelEnv } from "@tedix/api-contract/schemas/local-model";
import { repairJsonUnicode } from "@tedix/chat-transport/repair-json-unicode";
import type { AiGatewayTransportEnv } from "@tedix/workers-ai/gateway-transport";

export interface AzureGatewayEnv {
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_API_VERSION?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
	CF_AI_GATEWAY_TOKEN?: string;
}

export type WorkspaceModelEnv = AzureGatewayEnv &
	AiGatewayTransportEnv &
	LocalModelEnv & {
		ENVIRONMENT?: string;
		TEDIX_LOCAL_WORKERS_AI_ROUTE?: string;
		/** The platform's own Bedrock account and region; an own key brings its own. */
		AWS_BEDROCK_ACCOUNT_ID?: string;
		AWS_BEDROCK_REGION?: string;
	};

/** Placeholder that an unconfigured local checkout carries. */
const PLACEHOLDER = "configured-via-private-overlay";

export function configured(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed !== PLACEHOLDER ? trimmed : undefined;
}

/** Catalog validation is done at intake. Tell pi-ai it can use the chosen level. */
export function modelWithEffort<T extends Api>(
	model: Model<T>,
	effort: ModelReasoningEffort | undefined,
): Model<T> {
	return effort
		? {
				...model,
				reasoning: true,
				thinkingLevelMap: { xhigh: "xhigh", max: "max" },
			}
		: model;
}

export function requestContext(context: Context) {
	const normalized = normalizeContext(context);
	return {
		...normalized,
		messages: normalized.messages.map((message) =>
			message.role === "assistant"
				? {
						...message,
						content: message.content.map((part) =>
							part.type === "toolCall"
								? { ...part, arguments: repairJsonUnicode(part.arguments) }
								: part,
						),
					}
				: message,
		),
	};
}
