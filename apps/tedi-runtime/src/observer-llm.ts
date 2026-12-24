import { getModelCatalogWithRunnerPolicy } from "@tedix/db/queries/model-catalog";
import {
	CLOUDFLARE_AUTO_MODEL_REF,
	findCatalogEntry,
	offeredInChat,
	type ModelCatalogEntry,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
/** Observer inference follows the configured provider and propagates failures. */

import { cloudflareAutoRouterModel } from "@tedix/workers-ai/auto-router-model";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import { isVendorKeyModelProvider } from "@tedix/workers-ai/vendor-key";
import {
	aigMetadataRecord,
	observerCompletion as azureObserverCompletion,
	type ObserverCallOptions,
} from "./llm";
import { workersAiClient, type WorkersAiRuntimeEnv } from "./workers-ai-client";
import { modelForRoute } from "./model-for-route";
import { resolveModelRoute } from "./model-route";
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
	modelId: string,
	ownKey: boolean,
): Promise<string> {
	const result = await callWorkersAi(
		workersAiClient(
			opts.env,
			opts.beforeDispatch,
			opts.metadata?.actingUserId,
			ownKey,
		),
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

function catalogObserverDefault(
	catalog: ModelCatalogConfig | undefined,
	hasImages: boolean,
): string | undefined {
	if (!catalog) return undefined;
	const eligible = (entry: ModelCatalogEntry) =>
		offeredInChat(entry) &&
		(!hasImages || entry.imageInput === "supported") &&
		(entry.provider === "azure-openai" ||
			entry.provider === "aws-bedrock" ||
			entry.provider === "workers-ai" ||
			entry.provider === "gateway" ||
			isVendorKeyModelProvider(entry.provider));
	return (
		catalog.entries.find((entry) => entry.payer === "tenant" && eligible(entry))
			?.ref ??
		catalog.entries.find(
			(entry) =>
				entry.ref === catalog.defaults?.kernelRouteModelRef && eligible(entry),
		)?.ref
	);
}

/** Waits before each repeat send; Azure's fast `server_error` 500s clear within seconds. */
const AZURE_OBSERVER_RETRY_DELAYS_MS = [400, 1200];

function transientAzureStatus(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return status === 408 || (typeof status === "number" && status >= 500);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal!.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Repeats an Azure observer call after a transient provider error. Each repeat
 * is a fresh admitted request; a cancellation or a refusal is never repeated.
 */
async function azureWithTransientRetry(
	opts: ObserverCallOptions,
): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await azureObserverCompletion(opts);
		} catch (error) {
			const delay = AZURE_OBSERVER_RETRY_DELAYS_MS[attempt];
			if (delay === undefined || !transientAzureStatus(error)) throw error;
			await abortableDelay(delay, opts.signal);
		}
	}
}

export async function observerCompletion(
	opts: ConfiguredObserverCallOptions,
): Promise<string> {
	opts.signal?.throwIfAborted();
	const scope = await import("@tedix/db/core-store/scope");
	const hasCoreStore = scope.isD1CoreStore(opts.env)
		? opts.env.DB
		: (opts.env.CORE_HYPERDRIVE ?? opts.env.CORE_DATABASE_URL);
	const providers =
		!opts.modelCatalog && hasCoreStore
			? await scope.withCoreStore(opts.env, () =>
					getModelCatalogWithRunnerPolicy(
						scope.coreDb(opts.env),
						opts.metadata?.orgId ?? null,
					),
				)
			: undefined;
	const catalog = opts.modelCatalog ?? providers?.catalog;
	const ref =
		opts.modelRef ??
		(opts.deployment
			? `azure-openai/${opts.deployment}`
			: (providers?.policy?.backgroundModelRef ??
				catalogObserverDefault(catalog, Boolean(opts.images?.length))));
	const legacyDeployment = opts.env.AZURE_OBSERVER_DEPLOYMENT;
	const selectedRef =
		ref ?? (legacyDeployment ? `azure-openai/${legacyDeployment}` : undefined);
	const entry = selectedRef
		? findCatalogEntry(selectedRef, catalog?.entries)
		: undefined;
	// The catalog lists only models the organization's enabled providers serve.
	if (!entry)
		throw new Error(
			"Observer model is not configured in the trusted model catalog",
		);
	if (entry.provider === "azure-openai")
		opts = { ...opts, deployment: entry.modelId };
	try {
		if (
			opts.images?.length &&
			(entry.ref === CLOUDFLARE_AUTO_MODEL_REF ||
				entry.provider === "workers-ai")
		)
			throw new Error("Observer images need a model that accepts images");
		if (entry.ref === CLOUDFLARE_AUTO_MODEL_REF)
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
		// Only an Azure catalog entry reaches platform Azure.
		if (entry.provider === "azure-openai")
			return await azureWithTransientRetry(opts);
		// Every other ref runs the route and admission a chat turn on the model
		// uses, so the catalog's payer (Tedix, or the organization's own key or
		// gateway) pays for the call. A provider without a route fails here.
		const route = resolveModelRoute(opts.env, entry.ref, catalog?.entries);
		if (route.apiType === "workers-ai")
			return await observerViaWorkersAi(
				opts,
				route.modelId,
				route.ownKey === true,
			);
		return await observerViaLanguageModel(
			opts,
			modelForRoute(route, opts.metadata, undefined, opts.beforeDispatch),
		);
	} catch (error) {
		opts.signal?.throwIfAborted();
		throw error;
	}
}
