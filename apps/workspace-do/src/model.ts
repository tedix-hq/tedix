/**
 * Hosted chat uses admitted provider routes. Local Tedix also supports loopback.
 */
import type {
	AssistantMessageEventStream,
	Context,
} from "@earendil-works/pi-ai";
import {
	localModelConfig,
	localModelRef,
} from "@tedix/api-contract/schemas/local-model";
import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type { VendorKeyProvider } from "@tedix/api-contract/schemas/provider-execution";
import type { InferenceAdmissionPort, WorkspaceModelCall } from "./admission";
import { azureDeploymentOf, createAzureGatewayModel } from "./model-azure";
import { createBedrockKeyModel } from "./model-bedrock";
import { configuredWorkspaceModels } from "./model-catalog";
import { createGatewayModel, createLocalModel } from "./model-completions";
import type { WorkspaceModelEnv } from "./model-support";
import { createVendorKeyModel } from "./model-vendor-key";
import { createWorkersAiModel } from "./model-workers-ai";

export interface ModelPort {
	supportsImages?: boolean;
	/** Takes stored files by reference instead of the bytes of pictures. */
	takesFileReferences?: boolean;
	/** Model id for the prompt-cache key and telemetry. */
	id: string;
	contextWindow: number;
	maxOutputTokens: number;
	responseMetadata?(): { model?: string; usageReported: boolean };
	/**
	 * Why credit admission refused the last stream's model call, in words the
	 * person reads in the chat; null when it was admitted. The provider SDK
	 * replaces a refused fetch with its own connection error, so the loop asks.
	 */
	admissionRefusal?(): string | null;
	/** Set once a call moved from the organization's own key to Tedix credits. */
	ownKeyFallback?(): OwnKeyFallback | null;
	/** Why the organization's own provider did not answer the last call, or null. */
	ownProviderFailed?(): string | null;
	/** Structured gate preserved separately from the person's refusal text. */
	admissionRefusalCode?(): string | null;
	stream(
		context: Context,
		options?: {
			signal?: AbortSignal;
			maxTokens?: number;
			reasoningEffort?: ModelReasoningEffort;
		},
	): AssistantMessageEventStream;
}

/** The model on the person's own computer that answers, if one does. */
export function localWorkspaceModel(
	env: WorkspaceModelEnv,
	requestedId: string | undefined,
) {
	const config = localModelConfig(env);
	const modelId = requestedId ?? configuredWorkspaceModels(env)[0]?.id;
	const id = config?.ids.find((id) => localModelRef(id) === modelId);
	return config && id ? { config, id } : null;
}

export function createWorkspaceModel(
	env: WorkspaceModelEnv,
	call: WorkspaceModelCall,
	admission: InferenceAdmissionPort,
	requestedId?: string,
	supportsImages = false,
	/** The catalog's address for a model on the organization's own gateway. */
	gatewayBaseUrl?: string,
	/** The organization's own Workers AI key pays this model; see {@link ownKeyWorkersAiEntry}. */
	ownKey = false,
): ModelPort {
	if (requestedId?.startsWith("gateway/")) {
		if (!gatewayBaseUrl)
			throw Object.assign(
				new Error("This model's gateway is not on for the organization"),
				{ code: "model_unavailable" },
			);
		return createGatewayModel(call, admission, requestedId, gatewayBaseUrl);
	}
	const choices = configuredWorkspaceModels(env);
	const modelId = requestedId ?? choices[0]?.id;
	const local = localWorkspaceModel(env, modelId);
	if (local)
		return createLocalModel(
			call,
			admission,
			local.config,
			local.id,
			supportsImages,
		);
	// Anthropic, OpenAI and Google (the Gemini API) run only on the
	// organization's own key.
	const vendor = /^(anthropic|openai|google)\/(.+)$/.exec(modelId ?? "");
	if (vendor)
		return createVendorKeyModel(
			env,
			call,
			admission,
			vendor[1] === "google"
				? "google-ai-studio"
				: (vendor[1] as VendorKeyProvider),
			vendor[2]!,
			supportsImages,
		);
	// Amazon Bedrock runs only on the organization's own AWS key.
	if (modelId?.startsWith("aws-bedrock/"))
		return createBedrockKeyModel(
			env,
			call,
			admission,
			modelId.slice("aws-bedrock/".length),
		);
	// A catalog entry's Azure deployment runs on the admitted resource.
	const deployment = modelId ? azureDeploymentOf(modelId) : undefined;
	const ownKeyWorkersAi = ownKey && Boolean(modelId?.startsWith("@cf/"));
	if (
		!modelId ||
		(!deployment &&
			!ownKeyWorkersAi &&
			!choices.some((model) => model.id === modelId))
	)
		throw Object.assign(
			new Error(
				requestedId === undefined
					? "No model is configured for workspace chat"
					: "This model is not configured for workspace chat",
			),
			{ code: "model_unavailable" },
		);
	return modelId.startsWith("@cf/")
		? createWorkersAiModel(env, call, admission, modelId, ownKeyWorkersAi)
		: createAzureGatewayModel(env, call, admission, deployment, supportsImages);
}
