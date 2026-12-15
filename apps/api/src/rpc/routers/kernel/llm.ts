import type { LocalModelEnv } from "@tedix/api-contract/schemas/local-model";
import {
	findCatalogEntry,
	offeredInChat,
	type ModelOverride,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	effectiveProviders,
	organizationModelCatalog,
	servesBackgroundModel,
} from "@tedix/api-contract/utils/runner-providers";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import {
	getOrganizationProviders,
	getOrganizationRunnerPolicy,
} from "@tedix/db/queries/runner-policy";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import type { BedrockEnv } from "@tedix/workers-ai/gateway-transport";
import type { LanguageModel } from "ai";
import type { KernelGatewayContext } from "./gateway-attribution";
import {
	kernelModel,
	organizationKeyVendors,
	providerKernelModels,
	resolveKernelModel,
	selectKernelModel,
} from "./llm-selection";

// Preserve the existing LLM entry points exercised by the kernel tests.
export { azureGatewayByokHeaders, kernelGatewayFetch } from "./llm-azure";
export { kernelModel } from "./llm-selection";

/** Load one immutable publication before the synchronous provider adapter is selected. */
export async function configuredKernelModel(
	env: KernelEnv,
	override?: ModelOverride | { modelRef?: unknown } | null,
	context?: KernelGatewayContext | string,
) {
	if (isD1CoreStore(env) && !env.DB) return null;
	const store = coreDb(env);
	const config = await getPublishedModelCatalog(store);
	const gatewayContext =
		typeof context === "string" ? { organizationId: context } : context;
	if (gatewayContext?.organizationId)
		gatewayContext.ownKeyVendors = organizationKeyVendors(
			await getOrganizationProviders(store, gatewayContext.organizationId),
		);
	return resolveKernelModel(env, store, config, override, gatewayContext);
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
 * rest in catalog order. The platform fallback ladder is not used. Each call still passes billing admission, which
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
