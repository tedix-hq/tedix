import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import { isVendorKeyModelProvider } from "@tedix/workers-ai/vendor-key";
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

/** A `data:` or https image URL as a model file part; SDK V4 tags file data. */
function imageFilePart(url: string, specificationVersion: string) {
	const inline = /^data:([^;,]+);base64,(.*)$/s.exec(url);
	const data = inline ? inline[2]! : new URL(url);
	return {
		type: "file",
		mediaType: inline ? inline[1]! : "image/*",
		data:
			specificationVersion !== "v4"
				? data
				: data instanceof URL
					? { type: "url", url: data }
					: { type: "data", data },
	};
}

async function observerViaLanguageModel(
	opts: ConfiguredObserverCallOptions,
	model: Exclude<LanguageModel, string>,
): Promise<string> {
	const lastUser = opts.messages.findLastIndex(
		(message) => message.role === "user",
	);
	if (opts.images?.length && lastUser < 0)
		throw new Error("Observer images need a user message");
	const result = await model.doGenerate({
		prompt: opts.messages.map((message, index) =>
			message.role === "system"
				? { role: "system", content: message.content }
				: {
						role: message.role,
						content: [
							{ type: "text", text: message.content },
							...(index === lastUser
								? (opts.images ?? []).map((url) =>
										imageFilePart(url, model.specificationVersion),
									)
								: []),
						],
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
		if (
			opts.images?.length &&
			(opts.modelRef === CLOUDFLARE_AUTO_MODEL_REF ||
				entry.provider === "workers-ai")
		)
			throw new Error("Observer images need a model that accepts images");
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
		// These run through the same route and admission as a chat turn on the
		// model, so an organization's own key or gateway pays for its calls.
		if (
			entry.provider === "aws-bedrock" ||
			entry.provider === "gateway" ||
			isVendorKeyModelProvider(entry.provider)
		)
			return await observerViaLanguageModel(
				opts,
				modelForRoute(
					resolveModelRoute(opts.env, entry.ref, catalog?.entries),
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
