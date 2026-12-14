import { baseErrorConstructors } from "@tedix/api-contract/errors";

import { coreDb, coreQueryDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { estimateModelsDevCost } from "../../../services/models-dev-catalog";
import { resolveCapability } from "@tedix/db/queries/control-plane/capability";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import {
	getOrganizationProviders,
	getOrganizationRunnerPolicy,
} from "@tedix/db/queries/runner-policy";
import {
	effectiveProviders,
	gatewayForModelRef,
	orderedProviders,
	organizationModelCatalog,
	providerKeyFor,
	servesBackgroundModel,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-providers";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import {
	isVendorKeyModelProvider,
	VENDOR_KEY_MODEL_PROVIDERS,
	vendorKeyGatewayModel,
	vendorKeyGatewayRoute,
} from "@tedix/workers-ai/vendor-key";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import {
	buildTenantPaidCallRow,
	chatCompletionUsage,
} from "../../../services/tenant-paid-usage";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	MODEL_ROUTE_DEFINITION_KEY,
	parseModelRoutePolicy,
	tenantModelRouteHops,
} from "@tedix/api-contract/schemas/model-route";
import { tenantRouteChatModel } from "@tedix/workers-ai/tenant-route";
import {
	bedrockGatewayModel,
	bedrockGatewayRoute,
} from "@tedix/workers-ai/bedrock";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import {
	applyAiGatewayCustomCost,
	regionalAzureGatewayUrl,
	type BedrockEnv,
} from "@tedix/workers-ai/gateway-transport";
import { withModelFallback } from "@tedix/workers-ai/model-fallback";
import { fallbackPayerAllowed } from "@tedix/api-contract/schemas/model-fallback";
import { kernelFallbackHooks } from "./model-fallback";
import {
	azureExecutionIdentity,
	freezeProviderExecutionIdentity,
	gatewayExecutionIdentity,
	localModelExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
/** Kernel selections require a published model entry and a configured provider. */

import { createAzure } from "@ai-sdk/azure";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
	localModelConfig,
	localModelFetch,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import { isLocalDemoProject, isLoopbackUrl } from "@tedix/auth/local-demo";
import {
	buildModelRef,
	findCatalogEntry,
	offeredInChat,
	CLOUDFLARE_AUTO_MODEL_REF,
	PLATFORM_DEFAULT_MODEL_REF,
	type ModelOverride,
	type ModelProviderId,
	resolveModelSelection,
} from "@tedix/api-contract/schemas/model-catalog";
import { resolveAiGatewayTransport } from "@tedix/workers-ai/gateway-transport";
import { workersAiModel } from "@tedix/workers-ai/model";
import {
	cloudflareAutoRouterModel,
	selectWorkersAiModel,
} from "@tedix/workers-ai/model-select";
import { usingWorkersAiGateway } from "@tedix/workers-ai/transport";
import {
	defaultSettingsMiddleware,
	wrapLanguageModel,
	type LanguageModel,
} from "ai";
import {
	reserveKernelBilling,
	applyKernelGatewayCredential,
	applyKernelProviderCredential,
	kernelProviderRate,
	kernelRegionalExecution,
	kernelBedrockOwnKey,
} from "./billing-reservation";
import {
	type KernelGatewayContext,
	captureKernelAttemptUsage,
	kernelGatewayMetadata,
} from "./gateway-attribution";
import {
	type KernelWorkersAiEnv,
	kernelWorkersAiClient,
} from "./workers-ai-client";
import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { recordGatewayUsage } from "../../../services/gateway-usage";

const KERNEL_AVAILABLE_PROVIDERS: ReadonlySet<ModelProviderId> = new Set([
	"azure-openai",
	"aws-bedrock",
	"workers-ai",
	"cloudflare",
	"local-openai",
]);

/**
 * The own-key vendors this organization has switched on. Admission still
 * decrypts the key and enforces the spend limit on every call; this only
 * decides which models Home may select.
 */
function organizationKeyVendors(
	providers: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	return new Set(
		VENDOR_KEY_MODEL_PROVIDERS.filter((vendor) =>
			providerKeyFor(providers, vendor),
		),
	);
}

/** Load one immutable publication before the synchronous provider adapter is selected. */
export async function configuredKernelModel(
	env: KernelEnv,
	override?: ModelOverride | { modelRef?: unknown } | null,
	context?: KernelGatewayContext | string,
) {
	if (isD1CoreStore(env) && !env.DB) return null;
	const store = coreDb(env);
	const config = await getPublishedModelCatalog(store);
	// An organization's model-route override replaces the platform route for
	// its own runs. The run pins the resolved revision (context), and the
	// admission fence re-verifies that pin per call — an override landing
	// mid-run changes nothing the run already selected.
	const gatewayContext =
		typeof context === "string" ? { organizationId: context } : context;
	if (gatewayContext?.organizationId)
		gatewayContext.ownKeyVendors = organizationKeyVendors(
			await getOrganizationProviders(store, gatewayContext.organizationId),
		);
	return resolveKernelModel(env, store, config, override, gatewayContext);
}

async function resolveKernelModel(
	env: KernelEnv,
	store: ReturnType<typeof coreDb>,
	config: ModelCatalogConfig,
	override: ModelOverride | { modelRef?: unknown } | null | undefined,
	gatewayContext: KernelGatewayContext | undefined,
): Promise<SelectedKernelModel | null> {
	const ref =
		typeof (override ?? { modelRef: env.KERNEL_MODEL_REF?.trim() }).modelRef ===
		"string"
			? (override ?? { modelRef: env.KERNEL_MODEL_REF?.trim() }).modelRef
			: null;
	if (gatewayContext?.organizationId && typeof ref === "string") {
		const resolved = await resolveCapability(
			store,
			gatewayContext.organizationId,
			"model-route",
			gatewayContext.modelRouteRevisionId,
		);
		if (resolved?.owner === "organization") {
			gatewayContext.modelRouteRevisionId = resolved.revisionId;
			const policy = parseModelRoutePolicy(
				resolved.definition?.[MODEL_ROUTE_DEFINITION_KEY],
			);
			const hops = policy ? tenantModelRouteHops(policy, ref) : [];
			if (hops.length === 0 && !policy?.platformFallback) {
				// A broken override stops the call; never a silent platform fallback.
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: `Organization model routes do not serve model ${ref}`,
				});
			}
			if (hops.length > 0) {
				const models: LanguageModelV2[] = [];
				for (const hop of hops) {
					const secret = await getOrgSecret(
						store,
						gatewayContext.organizationId,
						hop.route.auth.credentialRef,
					);
					if (!secret || !env.SECRETS_MASTER_KEY) {
						throw baseErrorConstructors.SERVICE_UNAVAILABLE({
							message:
								"Organization model route credential reference does not resolve",
						});
					}
					const apiKey = await decryptSecret(
						env.SECRETS_MASTER_KEY,
						gatewayContext.organizationId,
						secret.encryptedValue,
					);
					models.push(
						tenantRouteChatModel({
							route: hop.route,
							upstreamModelId: hop.upstreamModelId,
							apiKey,
							fetchImpl: tenantKernelFetch(
								env,
								gatewayContext,
								hop.route.baseUrl,
								ref,
								hop.upstreamModelId,
							),
						}),
					);
				}
				if (policy?.platformFallback) {
					const platform = kernelModel(env, override, gatewayContext, config);
					if (platform) models.push(platform.model as LanguageModelV2);
				}
				const model =
					models.length === 1 ? models[0]! : chainedLanguageModel(models);
				const selected = {
					modelRef: ref,
					model,
					forOperation: () => selected,
					pricingIdentity: null,
					attempts: [] as NonNullable<
						KernelGatewayContext["executionAttempts"]
					>,
				};
				return selected;
			}
		}
	}
	return kernelModel(env, override, gatewayContext, config);
}

/**
 * Chain ordered model hops: a failing hop hands the call to the next — the
 * organization backup chain, then the opt-in platform hop. The last failure
 * is the error the caller sees.
 */
type LanguageModelV2 = Extract<LanguageModel, { specificationVersion: "v2" }>;

function chainedLanguageModel(models: LanguageModelV2[]): LanguageModelV2 {
	const [first] = models;
	const attempt =
		(kind: "doGenerate" | "doStream") =>
		(options: Parameters<LanguageModelV2["doGenerate"]>[0]) => {
			const chain = async (remaining: LanguageModelV2[]): Promise<unknown> => {
				const [head, ...tail] = remaining;
				try {
					return await (kind === "doGenerate"
						? head!.doGenerate(options)
						: head!.doStream(options));
				} catch (error) {
					if (tail.length === 0) throw error;
					return chain(tail);
				}
			};
			return chain(models);
		};
	return {
		...first!,
		doGenerate: attempt("doGenerate") as LanguageModelV2["doGenerate"],
		doStream: attempt("doStream") as LanguageModelV2["doStream"],
	};
}

/**
 * The billing-admitted fetch for a tenant hop: plan/entitlement admission
 * still runs per call (reserveKernelBilling) under the `tenant` provider
 * identity, so a revoked plan or route stops the call — while the hop itself
 * bills 0 credits (`tenant_paid`).
 */
function tenantKernelFetch(
	env: KernelEnv,
	context: KernelGatewayContext,
	baseUrl: string,
	requestModel: string,
	upstreamModelId: string,
): typeof fetch {
	let origin: string;
	try {
		origin = new URL(baseUrl).origin;
	} catch {
		origin = baseUrl;
	}
	const execution = freezeProviderExecutionIdentity({
		provider: "tenant",
		requestModel,
		gatewayAccountId: null,
		gatewayId: null,
		transportKind: "direct-https",
		apiKind: "tenant-chat",
		providerResource: null,
		providerOrigin: origin,
		deployment: upstreamModelId,
	});
	return async (url, init) => {
		const admitted = await reserveKernelBilling(env, {
			context,
			execution,
			body: init?.body,
		});
		const occurredAt = new Date().toISOString();
		const started = performance.now();
		let response: Response | undefined;
		try {
			response = await fetch(url, init);
			return response;
		} finally {
			await recordTenantPaidCall(env, {
				context: admitted,
				execution,
				response,
				occurredAt,
				callDurationMs: performance.now() - started,
			});
		}
	};
}

/**
 * Meter one organization-key call: its token usage joins the turn's attempt
 * evidence and the call appears in organization usage at 0 credits. A failed
 * write is logged; it never fails the call the organization already paid for.
 */
async function recordTenantPaidCall(
	env: KernelEnv,
	input: {
		context: KernelGatewayContext;
		execution: ProviderExecutionIdentity;
		response: Response | undefined;
		occurredAt: string;
		callDurationMs: number;
	},
): Promise<void> {
	const { context, execution, response } = input;
	if (!context.organizationId || !context.executionId) return;
	try {
		const usage =
			response?.ok === true
				? chatCompletionUsage(await response.clone().json())
				: null;
		const attempt = context.executionAttempts?.find(
			(candidate) => candidate.executionId === context.executionId,
		);
		if (attempt && usage) attempt.usage = usage;
		const estimate = usage
			? await estimateModelsDevCost(
					coreQueryDb(env),
					{
						providerOrigin: execution.providerOrigin ?? "",
						modelId: execution.deployment ?? execution.requestModel,
					},
					usage,
				).catch(() => null)
			: null;
		await insertCallCosts(coreDb(env), [
			buildTenantPaidCallRow({
				organizationId: context.organizationId,
				tediId: context.tediId ?? null,
				runId: context.runId ?? null,
				workItemId: context.workItemId ?? null,
				executionId: context.executionId,
				requestModel: execution.requestModel,
				upstreamModelId: execution.deployment ?? execution.requestModel,
				providerOrigin: execution.providerOrigin ?? "",
				usage,
				estimate,
				success: response?.ok === true,
				occurredAt: input.occurredAt,
				callDurationMs: input.callDurationMs,
			}),
		]);
	} catch (error) {
		console.error("[kernel] organization-key usage not recorded", {
			organizationId: context.organizationId,
			executionId: context.executionId,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

/** Select a background route from Providers, without a model fallback after admission. */
export async function configuredKernelRouteModel(
	env: KernelEnv,
	context: KernelGatewayContext,
): Promise<SelectedKernelModel | null> {
	if (!context.organizationId || (isD1CoreStore(env) && !env.DB)) return null;
	const store = coreDb(env);
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, context.organizationId),
	]);
	const providers = effectiveProviders(policy);
	const catalog = organizationModelCatalog(config, providers, policy);
	const ref = policy?.backgroundModelRef;
	const entries = ref
		? catalog.entries.filter((entry) => entry.ref === ref)
		: catalog.entries;
	const [selected] = providerKernelModels(
		env,
		{ ...context, organizationId: context.organizationId },
		catalog,
		entries,
		policy,
	);
	return selected ?? null;
}

/** Foreground routing and write planning retain their chat defaults. */
export async function configuredKernelPlanningModel(
	env: KernelEnv,
	context?: KernelGatewayContext | string,
	defaultChatModelRef?: string,
) {
	if (isD1CoreStore(env) && !env.DB) return null;
	const store = coreDb(env);
	const scoped =
		typeof context === "string" ? { organizationId: context } : context;
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, scoped?.organizationId ?? null),
	]);
	const providers = effectiveProviders(policy);
	const ref = policy?.backgroundModelRef;
	// Organization gateways here are adapted for buffered background calls.
	if (ref && !ref.startsWith("gateway/")) {
		const catalog = organizationModelCatalog(config, providers, policy);
		const entry = findCatalogEntry(ref, catalog.entries);
		if (!entry || !servesBackgroundModel(policy, entry.provider)) return null;
		// Admission still resolves the credential and enforces spend at dispatch.
		// A saved choice never falls through to a different provider.
		return selectKernelModel(
			env,
			{ modelRef: ref },
			{ ...scoped, ownKeyVendors: organizationKeyVendors(providers) },
			undefined,
			catalog,
			false,
		);
	}
	if (scoped?.organizationId)
		scoped.ownKeyVendors = organizationKeyVendors(providers);
	if (defaultChatModelRef)
		return resolveKernelModel(
			env,
			store,
			config,
			{ modelRef: defaultChatModelRef },
			scoped,
		);
	const platformRef = config.defaults?.kernelRouteModelRef;
	return (
		(platformRef
			? kernelModel(env, { modelRef: platformRef }, scoped, config)
			: null) ?? kernelModel(env, undefined, scoped, config)
	);
}

/**
 * The model an MCP evaluation of an organization's app runs on, admitted from
 * that organization's enabled Providers (Settings > Providers). A candidate
 * must be offered there (active, not hidden), route to one fixed model (no
 * adaptive router, so results stay comparable) and have a kernel adapter that
 * calls tools for this organization. A pinned ref is a calibration choice: it
 * is admitted or refused, never replaced. Without a pin the organization's
 * background model is tried first, then models it pays for itself, then the
 * rest in catalog order. Organization model routes and the platform fallback
 * ladder are not used. Each call still passes billing admission, which
 * applies residency, the provider key and its monthly spend limit, and
 * records the execution row with its payer.
 */
export async function admitEvaluationModel(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	pinnedRef?: string,
): Promise<(SelectedKernelModel & { modelRef: string }) | null> {
	if (isD1CoreStore(env) && !env.DB) return null;
	const store = coreDb(env);
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, context.organizationId),
	]);
	const providers = effectiveProviders(policy);
	const catalog = organizationModelCatalog(config, providers, policy);
	const scoped = {
		...context,
		source: "evaluation",
		ownKeyVendors: organizationKeyVendors(providers),
	};
	const candidates = pinnedRef
		? [pinnedRef]
		: [
				...(policy?.backgroundModelRef ? [policy.backgroundModelRef] : []),
				...catalog.entries
					.filter((entry) => entry.payer === "tenant")
					.map((entry) => entry.ref),
				...catalog.entries.map((entry) => entry.ref),
			];
	for (const ref of new Set(candidates)) {
		const entry = findCatalogEntry(ref, catalog.entries);
		if (
			!entry ||
			!offeredInChat(entry) ||
			entry.governance.routingMode !== "fixed" ||
			!servesBackgroundModel(policy, entry.provider)
		)
			continue;
		const selected = selectKernelModel(
			env,
			{ modelRef: ref },
			scoped,
			undefined,
			catalog,
			false,
		);
		if (selected) return { ...selected, modelRef: ref };
	}
	return null;
}

/** Ordered, fixed model candidates for bounded CMS and AEO structured calls. */
export async function* structuredKernelModels(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	pinnedRef?: string,
): AsyncGenerator<{ model: LanguageModel; modelRef: string }> {
	if (isD1CoreStore(env) && !env.DB) return;
	const store = coreDb(env);
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, context.organizationId),
	]);
	const providers = effectiveProviders(policy);
	const catalog = organizationModelCatalog(config, providers, policy);
	const background = policy?.backgroundModelRef;
	const entries = pinnedRef
		? catalog.entries.filter((entry) => entry.ref === pinnedRef)
		: [
				...catalog.entries.filter((entry) => entry.ref === background),
				...catalog.entries.filter((entry) => entry.ref !== background),
			];
	for (const selected of providerKernelModels(
		env,
		context,
		catalog,
		entries.filter(
			// The Workers AI structured adapter needs a JSON-mode model.
			(entry) =>
				entry.provider !== "workers-ai" ||
				/^@cf\/openai\/gpt-oss-(20|120)b$/.test(entry.modelId),
		),
		policy,
	))
		yield { model: selected.model, modelRef: selected.modelRef };
}

function* providerKernelModels(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	catalog: ModelCatalogConfig,
	entries: ModelCatalogConfig["entries"],
	policy: Awaited<ReturnType<typeof getOrganizationRunnerPolicy>>,
): Generator<SelectedKernelModel & { modelRef: string }> {
	const providers = effectiveProviders(policy);
	let afterTenant = false;
	for (const [id, source] of orderedProviders(providers, policy?.sourceOrder)) {
		if (!source.enabled) continue;
		const { kind } = source;
		if (kind !== "tedix_included" && kind !== "api_key" && kind !== "gateway")
			continue;
		const tedix = kind === "tedix_included";
		if (
			tedix &&
			(tedixCreditsOff(policy) ||
				(afterTenant && !tedixFallbackAllowed(policy)))
		)
			continue;
		for (const entry of entries) {
			if (!offeredInChat(entry) || entry.governance.routingMode !== "fixed")
				continue;
			const gateway =
				source.kind === "gateway"
					? gatewayForModelRef(providers, entry.ref)
					: null;
			if (
				source.kind === "gateway"
					? gateway?.id !== id
					: !source.chatProviders?.includes(entry.provider)
			)
				continue;
			if (
				tedix &&
				!["azure-openai", "aws-bedrock", "workers-ai"].includes(entry.provider)
			)
				continue;
			const scoped = {
				...context,
				providerSource: {
					id,
					modelRef: entry.ref,
					kind,
					afterTenant,
					gatewayBaseUrl: gateway?.baseUrl,
				},
				ownKeyVendors: organizationKeyVendors({ [id]: source }),
			};
			if (!tedix) afterTenant = true;
			const endpoint =
				source.apiKey?.vendor === "azure-openai"
					? source.apiKey.endpoint
					: undefined;
			const modelEnv = endpoint
				? {
						...env,
						AZURE_OPENAI_BASE_URL: endpoint,
						AZURE_CHAT_DEPLOYMENT: entry.modelId,
					}
				: env;
			const selected = gateway
				? kernelGatewayChatModel(modelEnv, scoped, entry.ref, gateway)
				: selectKernelModel(
						modelEnv,
						{ modelRef: entry.ref },
						scoped,
						undefined,
						catalog,
						false,
					);
			if (selected) yield { ...selected, modelRef: entry.ref };
		}
	}
}

function kernelGatewayChatModel(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	ref: string,
	gateway: NonNullable<ReturnType<typeof gatewayForModelRef>>,
): SelectedKernelModel | null {
	const url = `${gateway.baseUrl}/chat/completions`;
	if (modelRouteTargetBlockReason(url)) return null;
	const execution = gatewayExecutionIdentity({
		ref,
		baseUrl: gateway.baseUrl,
		model: gateway.model,
	});
	const attempts: SelectedKernelModel["attempts"] = [];
	const provider = createOpenAICompatible({
		name: "tenant-gateway",
		baseURL: gateway.baseUrl,
		supportsStructuredOutputs: true,
		fetch: async (target, init) => {
			if (String(target) !== url || init?.method !== "POST")
				throw new Error("Unexpected organization gateway request");
			init.signal?.throwIfAborted();
			const admitted = await reserveKernelBilling(env, {
				context: { ...context, executionAttempts: attempts },
				execution,
				body: init.body,
			});
			const headers = new Headers(init.headers);
			if (
				!applyKernelGatewayCredential(admitted, headers) ||
				!admitted.executionId
			)
				throw new Error("Organization gateway credentials were not admitted");
			init.signal?.throwIfAborted();
			const started = Date.now();
			let response: Response | undefined;
			try {
				response = await fetch(url, { ...init, headers, redirect: "manual" });
				return response;
			} finally {
				try {
					await recordGatewayUsage(env, {
						organizationId: context.organizationId,
						executionId: admitted.executionId,
						usage: response?.ok
							? chatCompletionUsage(
									await response
										.clone()
										.json()
										.catch(() => null),
								)
							: null,
						success: response?.ok === true,
						occurredAt: new Date(started).toISOString(),
						callDurationMs: Date.now() - started,
					});
				} catch (error) {
					console.warn("[kernel] organization gateway usage not recorded", {
						executionId: admitted.executionId,
						error: error instanceof Error ? error.name : "unknown",
					});
				}
			}
		},
	});
	return {
		modelRef: ref,
		model: observeKernelModel(provider.chatModel(gateway.model), attempts),
		pricingIdentity: execution,
		attempts,
		forOperation: () => kernelGatewayChatModel(env, context, ref, gateway)!,
	};
}

export interface KernelEnv extends BedrockEnv, LocalModelEnv {
	MCP_SERVICE?: CloudflareEnv["MCP_SERVICE"];
	MCP_URL?: string;
	PLATFORM_SERVICE_TOKEN?: string;
	DB?: D1Database;
	CORE_STORE?: string;
	AGENT_MEMORY?: AgentMemoryNamespace;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_BASE_URL?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
	/** Per-direct-read-turn hop budget (default 8). Fail-soft on bad values. */
	/** Max plan owners serialized into the LLM prompt (default 16). */
	KERNEL_MAX_PLAN_OWNERS?: string;
	/** Per-turn delegation fan-out cap (default 32). */
	KERNEL_MAX_DELEGATIONS?: string;
	/**
	 * AI Gateway attribution/observability. When both are set (they are, in the
	 * api worker env) the kernel's Azure chat calls route through
	 * the gateway's `azure-openai` provider path so kernel spend is counted
	 * and tagged `surface:kernel` (distinct from per-tedi chat). Incomplete
	 * configuration disables Azure and selects Workers AI.
	 */
	AI_GATEWAY_ACCOUNT_ID?: string;
	/** Shared Gateway for chat, cognition, and voice. */
	AI_GATEWAY_LLM_ID?: string;
	/** Authenticated-gateway token (CF API token with "AI Gateway Run"), sent as
	 * `cf-aig-authorization: Bearer <token>`. Absent → no header. */
	CF_AI_GATEWAY_TOKEN?: string;
	/**
	 * Comma-separated allowlist of AI Gateway provider segments served by an
	 * in-account gateway, which therefore ride the Workers AI binding instead of
	 * public HTTPS. Listing `azure-openai` routes kernel chat over the binding.
	 * See `@tedix/workers-ai/gateway-transport`.
	 */
	AI_GATEWAY_BINDING_PROVIDERS?: string;
	/**
	 * Loopback-only maintainer bridge used by `bun run-local --inference`.
	 * The bridge owns the Gateway token resolved from the secret provider; it is never written to
	 * generated Wrangler config or exposed to the local Worker.
	 */
	TEDIX_LOCAL_INFERENCE_PROXY_URL?: string;
	TEDIX_LOCAL_DEMO_ENABLED?: string;
	DESCOPE_PROJECT_ID?: string;
	/** Authenticated Workers AI binding used by the provider transport. */
	AI?: Ai;
	/** Explicit Workers AI model ID; otherwise use the published installation default. */
	KERNEL_WORKERS_AI_MODEL?: string;
	/** Explicit provider/model ref; absent selects Azure terra. */
	KERNEL_MODEL_REF?: string;
	/** Decrypts organization model-route credential references. */
	SECRETS_MASTER_KEY?: string;
	/**
	 * Route-pass hedge deadline (ms without a first partial before one identical
	 * second request starts; `route-planner.ts`). Unset → 5000; `0` disables.
	 */
	KERNEL_ROUTE_HEDGE_AFTER_MS?: string;
	/**
	 * Workers-AI BYOK API token (CF token with Workers AI access). When present
	 * alongside the AI Gateway vars, the Workers AI transport routes through the
	 * authenticated AI Gateway (`…/workers-ai/v1/chat/completions`) for unified
	 * billing/observability; absent → the token-free `env.AI` binding fallback.
	 */
	CF_WORKERS_AI_TOKEN?: string;
}

/**
 * Custom fetch that routes the kernel's AI-SDK Azure calls through the
 * Cloudflare AI Gateway and tags them `surface:kernel`. Mirrors
 * `apps/tedi-runtime/src/ai-sdk-adapter.ts` `gatewayFetch`: the SDK builds the
 * SDK-produced Azure URL and we deterministically rewrite it to the proven
 * gateway provider path rather than guessing the SDK's URL builder. Fail-safe:
 * missing Gateway configuration or a non-matching URL fails closed.
 */
export function azureGatewayByokHeaders(
	source: HeadersInit | undefined,
	aigToken: string,
	gatewayContext?: KernelGatewayContext | string,
): Headers {
	const headers = new Headers(source);
	headers.set(
		"cf-aig-metadata",
		JSON.stringify(kernelGatewayMetadata(gatewayContext)),
	);
	headers.set("cf-aig-authorization", `Bearer ${aigToken}`);
	// Missing stored BYOK credentials must fail rather than change the payer.
	headers.set("cf-aig-no-wholesale", "true");
	headers.delete("api-key");
	return headers;
}

function localInferenceProxyUrl(env: KernelEnv): string | null {
	const value = env.TEDIX_LOCAL_INFERENCE_PROXY_URL?.trim();
	return value &&
		env.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		isLocalDemoProject(env.DESCOPE_PROJECT_ID) &&
		isLoopbackUrl(value)
		? value.replace(/\/+$/, "")
		: null;
}

export function kernelGatewayFetch(
	env: KernelEnv,
	gatewayContext?: KernelGatewayContext | string,
): typeof fetch | undefined {
	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
	const localProxy = localInferenceProxyUrl(env);
	if (!accountId || !gatewayId) return undefined;
	// The loopback maintainer bridge terminates a public-shaped gateway URL, so
	// it is HTTPS-only by construction and never resolves a binding transport.
	const transport = localProxy
		? null
		: resolveAiGatewayTransport(env, gatewayId, "azure-openai");
	// The gateway is authenticated; no direct provider fallback is allowed.
	if (!transport && !localProxy) return undefined;
	const prefix = `${transport?.providerRoot ?? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/azure-openai`}/`;
	const aigToken = transport?.authorization;
	const send = transport?.fetch ?? fetch;
	return async (input, init) => {
		const original =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const url = new URL(original);
		const resource = /^([a-zA-Z0-9-]+)\.openai\.azure\.com$/.exec(
			url.hostname,
		)?.[1];
		if (
			url.protocol !== "https:" ||
			!resource ||
			url.port ||
			url.username ||
			url.password ||
			url.hash ||
			url.pathname !== "/openai/v1/responses" ||
			url.search
		) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message:
					"Refusing Azure request that cannot be routed through AI Gateway",
			});
		}
		const body =
			typeof input === "string" || input instanceof URL
				? init?.body
				: (init?.body ??
					(input instanceof Request && input.body
						? await input.clone().text()
						: undefined));
		const payload = typeof body === "string" ? JSON.parse(body) : null;
		if (
			!payload ||
			typeof payload.model !== "string" ||
			!payload.model.trim()
		) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Responses request is missing its deployment",
			});
		}
		const model = payload.model;
		const gatewayUrl = `${prefix}${resource}/openai/v1/responses`;
		const rewritten = localProxy
			? `${localProxy}${new URL(gatewayUrl).pathname}`
			: gatewayUrl;
		const reservedContext = await reserveKernelBilling(env, {
			context: gatewayContext,
			execution: azureExecutionIdentity({
				url: gatewayUrl,
				model,
				accountId: env.AI_GATEWAY_ACCOUNT_ID,
				gatewayId: env.AI_GATEWAY_LLM_ID,
				transportKind: transport?.kind ?? "https",
			}),
			body,
		});
		const sourceHeaders =
			init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const headers = aigToken
			? azureGatewayByokHeaders(sourceHeaders, aigToken, reservedContext)
			: new Headers(sourceHeaders);
		if (!aigToken) {
			headers.set(
				"cf-aig-metadata",
				JSON.stringify(kernelGatewayMetadata(reservedContext)),
			);
			headers.delete("api-key");
			headers.delete("cf-aig-authorization");
		}
		applyAiGatewayCustomCost(headers, kernelProviderRate(reservedContext));
		const regionalExecution = kernelRegionalExecution(reservedContext);
		const providerUrl = regionalExecution
			? regionalAzureGatewayUrl(rewritten, regionalExecution)
			: rewritten;
		if (applyKernelProviderCredential(reservedContext, headers))
			init = { ...init, redirect: "manual" };
		// Unrestricted requests keep Gateway BYOK; regional requests use the organization key.
		const response = await send(
			typeof input === "string" || input instanceof URL
				? providerUrl
				: new Request(providerUrl, input),
			{ ...init, headers, body },
		);
		if (regionalExecution && response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw baseErrorConstructors.BAD_GATEWAY({
				message: `Azure OpenAI redirect rejected (HTTP ${response.status})`,
			});
		}
		return response;
	};
}

/**
 * Resolve the Azure resource root (no trailing slash, no `/openai` suffix) from
 * either an explicit base URL or a resource name. Returns `null` when neither is
 * configured — the fail-soft analogue of the isolate's throwing `azureBaseUrl`.
 */
function resolveAzureBaseUrl(env: KernelEnv): string | null {
	const explicit = env.AZURE_OPENAI_BASE_URL?.trim();
	if (explicit) return explicit.replace(/\/+$/, "");
	const resource = env.AZURE_OPENAI_RESOURCE?.trim();
	if (resource) return `https://${resource}.openai.azure.com`;
	return null;
}

/** Size the prompt for the model actually selected for this operation. */
export function kernelServesWorkersAiLane(
	model: SelectedKernelModel | null,
): boolean {
	return (
		typeof model?.model === "object" && model.model.provider === "workers-ai"
	);
}

export interface SelectedKernelModel {
	/** Catalog identity, including an availability fallback selected for this operation. */
	modelRef?: string;
	model: LanguageModel;
	pricingIdentity: ProviderExecutionIdentity | null;
	attempts: NonNullable<KernelGatewayContext["executionAttempts"]>;
	forOperation: () => SelectedKernelModel;
	/** Route planning owns its single fallback and deadline. */
	forRouteOperation?: () => SelectedKernelModel;
	retryModel?: () => Promise<SelectedKernelModel | null>;
}

/** Each operation owns a fresh transport closure, including when callers run concurrently. */
function observeKernelModel(
	model: LanguageModel,
	attempts: SelectedKernelModel["attempts"],
): LanguageModel {
	if (typeof model === "string")
		throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
			message: "Kernel requires a concrete model",
		});
	return new Proxy(model, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (key !== "doGenerate" && key !== "doStream")
				return typeof value === "function" ? value.bind(target) : value;
			return async (...args: unknown[]) => {
				const start = attempts.length;
				const capture = (usage: unknown, providerMetadata?: unknown) => {
					if (attempts.length > start)
						captureKernelAttemptUsage(attempts, usage, providerMetadata);
				};
				try {
					const result = (await Reflect.apply(value, target, args)) as {
						usage?: unknown;
						providerMetadata?: unknown;
						stream: ReadableStream<{
							type: string;
							usage?: unknown;
							providerMetadata?: unknown;
						}>;
					};
					if (key === "doGenerate")
						capture(result.usage, result.providerMetadata);
					else
						result.stream = result.stream.pipeThrough(
							new TransformStream({
								transform(
									chunk: {
										type: string;
										usage?: unknown;
										providerMetadata?: unknown;
									},
									controller,
								) {
									if (chunk.type === "finish")
										capture(chunk.usage, chunk.providerMetadata);
									controller.enqueue(chunk);
								},
							}),
						);
					return result;
				} catch (error) {
					if (error && typeof error === "object" && "usage" in error)
						capture(error.usage);
					throw error;
				}
			};
		},
	});
}

export function kernelModel(
	env: KernelEnv,
	override?: ModelOverride | { modelRef?: unknown } | null,
	gatewayContext?: KernelGatewayContext | string,
	catalog?: ModelCatalogConfig,
): SelectedKernelModel | null {
	const selected = selectKernelModel(
		env,
		override,
		gatewayContext,
		undefined,
		catalog,
	);
	if (
		!selected ||
		env.TEDIX_LOCAL_DEMO_ENABLED === "true" ||
		typeof selected.model === "string" ||
		(isD1CoreStore(env) && !env.DB) ||
		!catalog ||
		typeof gatewayContext !== "object" ||
		!gatewayContext?.runId ||
		!gatewayContext.organizationId
	)
		return selected;
	const primaryRef =
		typeof override?.modelRef === "string"
			? override.modelRef
			: env.KERNEL_MODEL_REF?.trim() || PLATFORM_DEFAULT_MODEL_REF;
	const hooks = kernelFallbackHooks(
		coreDb(env),
		{
			organizationId: gatewayContext.organizationId,
			runId: gatewayContext.runId,
		},
		catalog,
	);
	const payerOf = (ref: string) =>
		findCatalogEntry(ref, catalog.entries)?.payer ?? "tedix";
	const tedixIncluded = catalog.providerFallback === "tedix_included";
	selected.forRouteOperation = () => {
		const route = selectKernelModel(
			env,
			override,
			gatewayContext,
			undefined,
			catalog,
		);
		if (!route)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Kernel model became unavailable",
			});
		route.retryModel = async () => {
			const policy = await hooks.load();
			if (policy.maxTransitions < 1) return null;
			for (const ref of policy.ladder[primaryRef] ?? []) {
				if (
					ref === primaryRef ||
					!fallbackPayerAllowed(
						payerOf(primaryRef),
						payerOf(ref),
						tedixIncluded,
					)
				)
					continue;
				const next = selectKernelModel(
					env,
					{ modelRef: ref },
					gatewayContext,
					undefined,
					catalog,
				);
				if (!next) continue;
				await hooks.record({
					from: primaryRef,
					to: ref,
					reason: "provider_unavailable",
					fromPayer: payerOf(primaryRef),
					toPayer: payerOf(ref),
					ordinal: 1,
					policyVersion: policy.version,
				});
				return next;
			}
			return null;
		};
		return route;
	};
	selected.model = withModelFallback(
		wrapLanguageModel({ model: selected.model, middleware: [] }),
		{
			primaryRef,
			load: hooks.load,
			payer: payerOf,
			tedixIncluded,
			record: async (step) => {
				await hooks.record(step);
				selected.modelRef = step.to;
			},
			resolve: (modelRef) => {
				const candidate = selectKernelModel(
					env,
					{ modelRef },
					gatewayContext,
					selected.attempts,
					catalog,
				);
				return candidate && typeof candidate.model !== "string"
					? wrapLanguageModel({ model: candidate.model, middleware: [] })
					: null;
			},
		},
	);
	return selected;
}

function selectKernelModel(
	env: KernelEnv,
	override?: ModelOverride | { modelRef?: unknown } | null,
	gatewayContext?: KernelGatewayContext | string,
	executionAttempts?: SelectedKernelModel["attempts"],
	catalog?: ModelCatalogConfig,
	allowFallback = true,
): SelectedKernelModel | null {
	const operationContext = gatewayContext;
	const forOperation = () => {
		const operation = allowFallback
			? kernelModel(env, override, operationContext, catalog)
			: selectKernelModel(
					env,
					override,
					operationContext,
					undefined,
					catalog,
					false,
				);
		if (!operation)
			throw baseErrorConstructors.SERVICE_UNAVAILABLE({
				message: "Kernel model became unavailable",
			});
		return operation;
	};
	const attempts: SelectedKernelModel["attempts"] = executionAttempts ?? [];
	gatewayContext = {
		...(typeof gatewayContext === "string"
			? { organizationId: gatewayContext }
			: gatewayContext),
		executionAttempts: attempts,
	};
	const effectiveOverride = override ?? {
		modelRef: env.KERNEL_MODEL_REF?.trim() || PLATFORM_DEFAULT_MODEL_REF,
	};
	const registered =
		typeof effectiveOverride.modelRef === "string"
			? findCatalogEntry(effectiveOverride.modelRef, catalog?.entries)
			: undefined;
	if (
		!registered ||
		!(
			KERNEL_AVAILABLE_PROVIDERS.has(registered.provider) ||
			gatewayContext.ownKeyVendors?.has(registered.provider)
		)
	)
		return null;
	if (isVendorKeyModelProvider(registered.provider)) {
		const provider = registered.provider;
		const route = vendorKeyGatewayRoute(env, provider, registered.modelId);
		if (!route) return null;
		const model = vendorKeyGatewayModel(route, async ({ execution, body }) => {
			const admitted = await reserveKernelBilling(env, {
				context: gatewayContext,
				execution,
				body,
			});
			return {
				metadata: JSON.stringify(kernelGatewayMetadata(admitted)),
				applyProviderCredential: (headers) => {
					applyKernelProviderCredential(admitted, headers);
				},
				hasKey: Boolean(kernelRegionalExecution(admitted)),
			};
		});
		return {
			modelRef: registered.ref,
			model: observeKernelModel(model, attempts),
			pricingIdentity: route.execution,
			forOperation,
			attempts,
		};
	}
	if (registered.provider === "local-openai") {
		const local = localModelConfig(env);
		if (!local?.ids.includes(registered.modelId)) return null;
		const execution = localModelExecutionIdentity(
			local.baseUrl,
			registered.modelId,
		);
		const provider = createOpenAICompatible({
			name: "local-openai",
			baseURL: local.baseUrl,
			fetch: localModelFetch(local.baseUrl, local.apiKey, async (request) => {
				await reserveKernelBilling(env, {
					context: gatewayContext,
					execution,
					body: await request.clone().text(),
				});
			}),
		});
		return {
			modelRef: registered.ref,
			model: observeKernelModel(
				provider.chatModel(registered.modelId),
				attempts,
			),
			pricingIdentity: execution,
			forOperation,
			attempts,
		};
	}
	// Explicit fixed provider choices are preserved; failures do not change authority.
	if (
		typeof effectiveOverride.modelRef === "string" &&
		effectiveOverride.modelRef.startsWith("workers-ai/")
	) {
		const workersAiEnv = env as KernelWorkersAiEnv;
		// The organization's own Workers AI key (Settings > Providers) needs no
		// Tedix route here: admission moves the call to the key's account.
		const ownKey =
			registered.modelId.startsWith("@cf/") &&
			Boolean(gatewayContext.ownKeyVendors?.has("workers-ai"));
		if (ownKey || workersAiEnv.AI || usingWorkersAiGateway(workersAiEnv)) {
			const modelId = resolveKernelWorkersAiModel(
				{
					...env,
					KERNEL_MODEL_REF: effectiveOverride.modelRef,
				},
				catalog,
			);
			return {
				modelRef: registered.ref,
				model: observeKernelModel(
					workersAiModel(
						kernelWorkersAiClient(
							workersAiEnv,
							gatewayContext,
							undefined,
							ownKey,
						),
						modelId,
					) as LanguageModel,
					attempts,
				),
				forOperation,
				pricingIdentity: env.AI_GATEWAY_ACCOUNT_ID?.trim()
					? {
							provider: "workers-ai",
							requestModel: modelId,
							gatewayAccountId: env.AI_GATEWAY_ACCOUNT_ID.trim(),
							gatewayId: env.AI_GATEWAY_LLM_ID?.trim() || null,
							transportKind: "workers-ai-binding",
							apiKind: "workers-ai-chat",
							providerResource: null,
							providerOrigin: null,
							deployment: null,
						}
					: null,
				attempts,
			};
		}
		return null;
	}
	if (effectiveOverride.modelRef === CLOUDFLARE_AUTO_MODEL_REF) {
		const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
		const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
		if (gatewayId && accountId && env.CF_AI_GATEWAY_TOKEN?.trim()) {
			const model = cloudflareAutoRouterModel(
				kernelWorkersAiClient(env as KernelWorkersAiEnv, gatewayContext),
				{
					gatewayId,
					attribution: kernelGatewayMetadata(gatewayContext),
					...(typeof operationContext === "object" &&
					operationContext?.sessionKey
						? { sessionId: operationContext.sessionKey }
						: {}),
				},
			);
			return {
				modelRef: registered.ref,
				model: observeKernelModel(model as LanguageModel, attempts),
				forOperation,
				pricingIdentity: {
					provider: "workers-ai",
					requestModel: CLOUDFLARE_AUTO_MODEL_REF,
					gatewayAccountId: accountId,
					gatewayId,
					transportKind: "gateway-https",
					apiKind: "workers-ai-chat",
					providerResource: null,
					providerOrigin: null,
					deployment: null,
				},
				attempts,
			};
		}
		return null;
	}
	if (registered.provider === "aws-bedrock") {
		const route = bedrockGatewayRoute(env, registered.modelId);
		if (
			!route ||
			(gatewayContext.providerSource &&
				!route.tedixPaid &&
				!gatewayContext.ownKeyVendors?.has("aws-bedrock"))
		)
			return null;
		const model = bedrockGatewayModel(route, async ({ execution, body }) => {
			const admitted = await reserveKernelBilling(env, {
				context: gatewayContext,
				execution,
				body,
			});
			if (kernelRegionalExecution(admitted))
				throw new Error(
					"Bedrock BYOK does not accept organization provider credentials",
				);
			return {
				metadata: JSON.stringify(kernelGatewayMetadata(admitted)),
				ownKey: kernelBedrockOwnKey(admitted),
			};
		});
		return {
			modelRef: registered.ref,
			model: observeKernelModel(model, attempts),
			pricingIdentity: route.execution,
			forOperation,
			attempts,
		};
	}
	if (registered.provider !== "azure-openai") return null;
	const gatewayFetch = kernelGatewayFetch(env, gatewayContext);
	if (!gatewayFetch) return null;

	const baseURL = resolveAzureBaseUrl(env);
	if (!baseURL) return null;

	const envDeployment = env.AZURE_CHAT_DEPLOYMENT?.trim();
	if (!envDeployment) return null;

	let deployment = envDeployment;
	if (effectiveOverride) {
		const selection = resolveModelSelection({
			defaultRef: buildModelRef("azure-openai", envDeployment),
			override: effectiveOverride,
			availableProviders: new Set(["azure-openai"]),
			catalog: catalog?.entries,
		});
		if (
			selection?.source === "override" &&
			selection.provider === "azure-openai"
		) {
			deployment = selection.modelId;
		}
	}

	const azure = createAzure({
		// createAzure requires a non-empty SDK credential even though gatewayFetch
		// removes it on the BYOK path before the request leaves the Worker.
		apiKey: "cloudflare-ai-gateway-byok",
		baseURL: `${baseURL}/openai/v1`,
		fetch: gatewayFetch,
	});

	// Responses supports tool-enabled GPT-6 with model-specific reasoning settings.
	const transport = resolveAiGatewayTransport(
		env,
		env.AI_GATEWAY_LLM_ID ?? "",
		"azure-openai",
	);
	let pricingIdentity: ProviderExecutionIdentity | null = null;
	if (transport)
		pricingIdentity = azureExecutionIdentity({
			url: `${transport.providerRoot}/${new URL(baseURL).hostname.split(".")[0]}/openai/v1/responses`,
			model: deployment,
			accountId: env.AI_GATEWAY_ACCOUNT_ID,
			gatewayId: env.AI_GATEWAY_LLM_ID,
			transportKind: transport.kind,
		});
	return {
		modelRef: registered.ref,
		model: observeKernelModel(
			wrapLanguageModel({
				model: azure.responses(deployment),
				middleware: [
					{
						transformParams: async ({ params }) => ({
							...params,
							tools: params.tools?.map((entry) =>
								entry.type === "function" && entry.strict == null
									? { ...entry, strict: false }
									: entry,
							),
						}),
					},
					defaultSettingsMiddleware({
						settings: {
							providerOptions: {
								azure: {
									store: false,
									include: ["reasoning.encrypted_content"],
									// Luna supports none; Sol/Astra require reasoning.
									...(deployment === "gpt-6-luna"
										? { reasoningEffort: "none" }
										: {}),
								},
							},
						},
					}),
				],
			}),
			attempts,
		),
		pricingIdentity,
		attempts,
		forOperation,
	};
}

/** Resolve a registered Workers AI ref using the installation default when needed. */
export function resolveKernelWorkersAiModel(
	env: KernelEnv,
	catalog?: ModelCatalogConfig,
): string {
	return selectWorkersAiModel(
		env.KERNEL_WORKERS_AI_MODEL?.trim() ||
			catalog?.defaults?.workersAiModelRef?.slice("workers-ai/".length) ||
			"",
		env.KERNEL_MODEL_REF,
		catalog?.entries,
	);
}
