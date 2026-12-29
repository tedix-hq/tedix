import type { LocalModelEnv } from "@tedix/api-contract/schemas/local-model";
import {
	findCatalogEntry,
	type ModelOverride,
} from "@tedix/api-contract/schemas/model-catalog";
import type {
	ModelFallbackReason,
	OwnProviderFailedError,
} from "@tedix/api-contract/schemas/model-fallback";
import { ownModelGoneText } from "@tedix/api-contract/schemas/model-fallback";
import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	effectiveProviders,
	servesBackgroundModel,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import type { BedrockEnv } from "@tedix/workers-ai/gateway-transport";
import type { LanguageModel } from "ai";
import { organizationKeyVendors } from "../../../services/model-catalog-providers";
import type { KernelGatewayContext } from "./gateway-attribution";
import {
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
	const store = coreDb(env);
	const gatewayContext =
		typeof context === "string" ? { organizationId: context } : context;
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, gatewayContext?.organizationId ?? null),
	]);
	return resolveKernelModel(env, config, override, gatewayContext, policy);
}

/** Select a background route from Providers, without a model fallback after admission. */
export async function configuredKernelRouteModel(
	env: KernelEnv,
	context: KernelGatewayContext,
): Promise<SelectedKernelModel | null> {
	if (!context.organizationId) return null;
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
	requireOwnModel = false,
) {
	const store = coreDb(env);
	const scoped =
		typeof context === "string" ? { organizationId: context } : context;
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, scoped?.organizationId ?? null),
	]);
	if (requireOwnModel && defaultChatModelRef && scoped?.organizationId) {
		const providers = effectiveProviders(policy);
		const catalog = organizationModelCatalog(config, providers, policy);
		const [selected] = providerKernelModels(
			env,
			{ ...scoped, organizationId: scoped.organizationId },
			catalog,
			catalog.entries.filter((entry) => entry.ref === defaultChatModelRef),
			policy,
			true,
		);
		if (!selected) throw new Error(ownModelGoneText(defaultChatModelRef));
		return selected;
	}
	const ref = policy?.backgroundModelRef;
	if (ref) {
		// A saved choice never falls through to a different provider.
		if (ref.startsWith("gateway/"))
			return resolveKernelModel(env, config, { modelRef: ref }, scoped, policy);
		const providers = effectiveProviders(policy);
		const catalog = organizationModelCatalog(config, providers, policy);
		const entry = findCatalogEntry(ref, catalog.entries);
		if (!entry || !servesBackgroundModel(policy, entry.provider)) return null;
		return selectKernelModel(
			env,
			{ modelRef: ref },
			{ ...scoped, ownKeyVendors: organizationKeyVendors(providers) },
			undefined,
			catalog,
			false,
		);
	}
	if (defaultChatModelRef)
		return resolveKernelModel(
			env,
			config,
			{ modelRef: defaultChatModelRef },
			scoped,
			policy,
		);
	const platformRef = config.defaults?.kernelRouteModelRef;
	return (
		(platformRef
			? resolveKernelModel(
					env,
					config,
					{ modelRef: platformRef },
					scoped,
					policy,
				)
			: null) ?? resolveKernelModel(env, config, undefined, scoped, policy)
	);
}

/**
 * The model an MCP evaluation of an organization's app runs on, admitted from
 * that organization's enabled Providers (Settings > Providers). A candidate
 * must be offered there (active, not hidden), route to one fixed model (no
 * adaptive router, so results stay comparable) and have a kernel adapter that
 * calls tools for this organization. A pinned ref is a calibration choice: it
 * is admitted or refused, never replaced. Without a pin the organization's
 * background model is tried first, then every offered model. Both go through
 * the organization's Providers sources in their order, including its own
 * gateways, and follow its Tedix fallback policy. The platform fallback ladder
 * is not used. Each call still passes billing admission, which
 * applies residency, the provider key and its monthly spend limit, and
 * records the execution row with its payer.
 */
export async function admitEvaluationModel(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	pinnedRef?: string,
): Promise<(SelectedKernelModel & { modelRef: string }) | null> {
	const store = coreDb(env);
	const [config, policy] = await Promise.all([
		getPublishedModelCatalog(store),
		getOrganizationRunnerPolicy(store, context.organizationId),
	]);
	const providers = effectiveProviders(policy);
	const catalog = organizationModelCatalog(config, providers, policy);
	const scoped = { ...context, source: "evaluation" };
	const background = policy?.backgroundModelRef;
	const servable = catalog.entries.filter((entry) =>
		servesBackgroundModel(policy, entry.provider),
	);
	// Each group goes through Providers, which owns source order, own
	// gateways and the Tedix fallback policy.
	const groups = pinnedRef
		? [servable.filter((entry) => entry.ref === pinnedRef)]
		: [servable.filter((entry) => entry.ref === background), servable];
	for (const entries of groups) {
		const [selected] = providerKernelModels(
			env,
			scoped,
			catalog,
			entries,
			policy,
		);
		if (selected) return selected;
	}
	return null;
}

/** Ordered, fixed model candidates for bounded CMS and AEO structured calls. */
export async function* structuredKernelModels(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	pinnedRef?: string,
): AsyncGenerator<{ model: LanguageModel; modelRef: string }> {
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
	CORE_STORE?: string;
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
	 * and tagged `surface:kernel` (distinct from per-tedi chat). Tenant Azure
	 * uses the direct route from Providers admission.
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
	retryModel?: (
		reason?: ModelFallbackReason,
	) => Promise<SelectedKernelModel | null>;
	/** Set on an organization's own provider: names its failure for the person. */
	ownProviderError?: (error: unknown) => OwnProviderFailedError | null;
}
