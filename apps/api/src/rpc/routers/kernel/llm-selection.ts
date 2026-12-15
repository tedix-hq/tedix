import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	CLOUDFLARE_AUTO_MODEL_REF,
	PLATFORM_DEFAULT_MODEL_REF,
	findCatalogEntry,
	offeredInChat,
	type ModelOverride,
	type ModelProviderId,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import { fallbackPayerAllowed } from "@tedix/api-contract/schemas/model-fallback";
import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	gatewayForModelRef,
	orderedProviders,
	organizationModelCatalog,
	providerKeyFor,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-providers";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { withModelFallback } from "@tedix/workers-ai/model-fallback";
import {
	isVendorKeyModelProvider,
	VENDOR_KEY_MODEL_PROVIDERS,
} from "@tedix/workers-ai/vendor-key";
import { wrapLanguageModel } from "ai";
import type { KernelGatewayContext } from "./gateway-attribution";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import { kernelAzureModel } from "./llm-azure";
import { observeKernelModel } from "./llm-observation";
import {
	kernelAutoModel,
	kernelBedrockModel,
	kernelGatewayChatModel,
	kernelLocalModel,
	kernelVendorKeyModel,
	kernelWorkersAiModel,
} from "./llm-transports";
import { kernelFallbackHooks } from "./model-fallback";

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
export function organizationKeyVendors(
	providers: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	return new Set(
		VENDOR_KEY_MODEL_PROVIDERS.filter((vendor) =>
			providerKeyFor(providers, vendor),
		),
	);
}

export async function resolveKernelModel(
	env: KernelEnv,
	store: ReturnType<typeof coreDb>,
	config: ModelCatalogConfig,
	override: ModelOverride | { modelRef?: unknown } | null | undefined,
	gatewayContext: KernelGatewayContext | undefined,
): Promise<SelectedKernelModel | null> {
	const ref = (override ?? { modelRef: env.KERNEL_MODEL_REF?.trim() }).modelRef;
	// A model on the organization's own gateway runs only as that Providers
	// source: admission re-reads the source, its base URL, key and monthly
	// limit on every call, and no other provider takes over when it fails.
	if (
		gatewayContext?.organizationId &&
		typeof ref === "string" &&
		gatewayProviderOfRef(ref)
	) {
		const policy = await getOrganizationRunnerPolicy(
			store,
			gatewayContext.organizationId,
		);
		const catalog = organizationModelCatalog(
			config,
			effectiveProviders(policy),
			policy,
		);
		const [selected] = providerKernelModels(
			env,
			{ ...gatewayContext, organizationId: gatewayContext.organizationId },
			catalog,
			catalog.entries.filter((entry) => entry.ref === ref),
			policy,
		);
		return selected ?? null;
	}
	return kernelModel(env, override, gatewayContext, config);
}

export function* providerKernelModels(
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

export function selectKernelModel(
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
	// An unavailable fixed provider does not change the caller's authority.
	let transport: Pick<SelectedKernelModel, "model" | "pricingIdentity"> | null =
		null;
	if (isVendorKeyModelProvider(registered.provider)) {
		transport = kernelVendorKeyModel(
			env,
			gatewayContext,
			registered.provider,
			registered.modelId,
		);
	} else if (registered.provider === "local-openai") {
		transport = kernelLocalModel(env, gatewayContext, registered.modelId);
	} else if (
		typeof effectiveOverride.modelRef === "string" &&
		effectiveOverride.modelRef.startsWith("workers-ai/")
	) {
		transport = kernelWorkersAiModel(
			env,
			gatewayContext,
			effectiveOverride.modelRef,
			registered.modelId,
			catalog,
		);
	} else if (effectiveOverride.modelRef === CLOUDFLARE_AUTO_MODEL_REF) {
		transport = kernelAutoModel(env, gatewayContext, operationContext);
	} else if (registered.provider === "aws-bedrock") {
		transport = kernelBedrockModel(env, gatewayContext, registered.modelId);
	} else if (registered.provider === "azure-openai") {
		transport = kernelAzureModel(
			env,
			gatewayContext,
			registered.modelId,
			effectiveOverride,
			catalog,
		);
	}
	if (!transport) return null;
	return {
		modelRef: registered.ref,
		model: observeKernelModel(transport.model, attempts),
		pricingIdentity: transport.pricingIdentity,
		forOperation,
		attempts,
	};
}
