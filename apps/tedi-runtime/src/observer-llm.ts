import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
/** Observer inference follows the configured provider and propagates failures. */

import {
	cloudflareAutoRouterModel,
	CLOUDFLARE_AUTO_MODEL_REF,
} from "@tedix/workers-ai/model-select";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import {
	aigMetadataRecord,
	observerCompletion as azureObserverCompletion,
	type ObserverCallOptions,
} from "./llm";
import { workersAiClient, type WorkersAiRuntimeEnv } from "./workers-ai-client";
import { modelForRoute, resolveModelRoute } from "./model-route";
import type { LanguageModel } from "ai";

export type ObserverEnv = ObserverCallOptions["env"] &
	WorkersAiRuntimeEnv & {
		DB?: D1Database;
		CORE_STORE?: string;
		CORE_HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
		CORE_DATABASE_URL?: string;
	};

export interface ConfiguredObserverCallOptions extends Omit<
	ObserverCallOptions,
	"env"
> {
	env: ObserverEnv;
	modelRef?: string | null;
	modelCatalog?: ModelCatalogConfig;
}

async function observerViaLanguageModel(
	opts: ConfiguredObserverCallOptions,
	model: Exclude<LanguageModel, string>,
): Promise<string> {
	const result = await model.doGenerate({
		prompt: opts.messages.map((message) =>
			message.role === "system"
				? { role: "system", content: message.content }
				: {
						role: message.role,
						content: [{ type: "text", text: message.content }],
					},
		),
		temperature: opts.temperature ?? 0.3,
		maxOutputTokens: opts.maxCompletionTokens ?? 4000,
		responseFormat: { type: opts.responseFormat === "text" ? "text" : "json" },
		abortSignal: opts.signal,
	} as never);
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
}

/** Explicit Workers AI model selection. */
async function observerViaWorkersAi(
	opts: ConfiguredObserverCallOptions,
): Promise<string> {
	const modelId = opts.modelRef?.startsWith("workers-ai/")
		? opts.modelRef.slice("workers-ai/".length)
		: opts.env.TEDI_WORKERS_AI_MODEL?.trim() || "";
	const result = await callWorkersAi(
		workersAiClient(opts.env, opts.beforeDispatch, opts.metadata?.actingUserId),
		modelId,
		{
			messages: opts.messages,
			temperature: opts.temperature ?? 0.3,
			max_tokens: opts.maxCompletionTokens ?? 4000,
			...(opts.responseFormat === "text"
				? {}
				: { response_format: { type: "json_object" as const } }),
			signal: opts.signal,
			attribution: aigMetadataRecord(opts.metadata) ?? undefined,
		},
	);
	return result.text;
}

export async function observerCompletion(
	opts: ConfiguredObserverCallOptions,
): Promise<string> {
	opts.signal?.throwIfAborted();
	const scope = await import("@tedix/db/core-store/scope");
	const hasCoreStore = scope.isD1CoreStore(opts.env)
		? opts.env.DB
		: (opts.env.CORE_HYPERDRIVE ?? opts.env.CORE_DATABASE_URL);
	const catalog =
		opts.modelCatalog ??
		(hasCoreStore
			? await scope.withCoreStore(opts.env, () =>
					getModelCatalogConfig(
						scope.coreDb(opts.env),
						opts.metadata?.orgId ?? null,
					),
				)
			: undefined);
	const ref =
		opts.modelRef ??
		`azure-openai/${opts.deployment || opts.env.AZURE_OBSERVER_DEPLOYMENT}`;
	const entry = findCatalogEntry(ref, catalog?.entries);
	// The catalog lists only models the organization's enabled providers serve.
	if (!entry)
		throw new Error(
			"Observer model is not configured in the trusted model catalog",
		);
	if (entry.provider === "azure-openai")
		opts = { ...opts, deployment: entry.modelId };
	try {
		// No ref = the observer's env default Azure deployment (the runtime's
		// model policy resolves `cloudflare/auto` to no ref for this surface).
		const routed =
			opts.modelRef === CLOUDFLARE_AUTO_MODEL_REF ||
			entry.provider === "workers-ai" ||
			entry.provider === "aws-bedrock";
		if (routed && opts.images?.length)
			throw new Error("Observer images need an Azure vision deployment");
		if (opts.modelRef === CLOUDFLARE_AUTO_MODEL_REF)
			return await observerViaLanguageModel(
				opts,
				cloudflareAutoRouterModel(
					workersAiClient(
						opts.env,
						opts.beforeDispatch,
						opts.metadata?.actingUserId,
					),
					{
						gatewayId: opts.env.AI_GATEWAY_LLM_ID?.trim() ?? "",
						attribution: aigMetadataRecord(opts.metadata) ?? undefined,
					},
				),
			);
		if (entry.provider === "aws-bedrock")
			return await observerViaLanguageModel(
				opts,
				modelForRoute(
					resolveModelRoute(opts.env, entry.ref),
					opts.metadata,
					undefined,
					opts.beforeDispatch,
				),
			);
		if (opts.modelRef?.startsWith("workers-ai/"))
			return await observerViaWorkersAi(opts);
		return await azureObserverCompletion(opts);
	} catch (error) {
		opts.signal?.throwIfAborted();
		throw error;
	}
}
