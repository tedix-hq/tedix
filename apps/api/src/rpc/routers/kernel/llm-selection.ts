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
import {
	fallbackPayerAllowed,
	findOwnProviderFailedError,
	OwnProviderFailedError,
	ownProviderFailure,
} from "@tedix/api-contract/schemas/model-fallback";
import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	providerKeyFor,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	gatewayForModelRef,
	organizationModelCatalog,
} from "@tedix/api-contract/utils/runner-providers";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import { coreDb } from "@tedix/db/core-store/scope";
import { withModelFallback } from "@tedix/workers-ai/model-fallback";
import { isVendorKeyModelProvider } from "@tedix/workers-ai/vendor-key";
import { wrapLanguageModel } from "ai";
import { organizationKeyVendors } from "../../../services/model-catalog-providers";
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

export function resolveKernelModel(
	env: KernelEnv,
	config: ModelCatalogConfig,
	override: ModelOverride | { modelRef?: unknown } | null | undefined,
	gatewayContext: KernelGatewayContext | undefined,
	policy: OrganizationRunnerPolicy | undefined,
): SelectedKernelModel | null {
	const ref = (override ?? { modelRef: env.KERNEL_MODEL_REF?.trim() }).modelRef;
	if (!gatewayContext?.organizationId)
		return kernelModel(env, override, gatewayContext, config);
	const providers = effectiveProviders(policy);
	const catalog = policy
		? organizationModelCatalog(config, providers, policy)
		: config;
	const scoped = {
		...gatewayContext,
		organizationId: gatewayContext.organizationId,
		ownKeyVendors: organizationKeyVendors(providers),
	};
	// A model on the organization's own gateway runs only as that Providers
	// source: admission re-reads the source, its base URL, key and monthly
	// limit on every call, and no other provider takes over when it fails.
	if (typeof ref === "string" && gatewayProviderOfRef(ref)) {
		const [selected] = providerKernelModels(
			env,
			scoped,
			catalog,
			catalog.entries.filter((entry) => entry.ref === ref),
			policy,
		);
		return selected ?? null;
	}
	return kernelModel(env, override, scoped, catalog);
}

export function* providerKernelModels(
	env: KernelEnv,
	context: KernelGatewayContext & { organizationId: string },
	catalog: ModelCatalogConfig,
	entries: ModelCatalogConfig["entries"],
	policy: OrganizationRunnerPolicy | undefined,
	ownOnly = false,
): Generator<SelectedKernelModel & { modelRef: string }> {
	const providers = effectiveProviders(policy);
	let afterTenant = false;
	for (const [id, source] of orderedProviders(providers, policy?.sourceOrder)) {
		if (!source.enabled) continue;
		const { kind } = source;
		if (kind !== "tedix_included" && kind !== "api_key" && kind !== "gateway")
			continue;
		const tedix = kind === "tedix_included";
		if (tedix && ownOnly) continue;
		if (
			tedix &&
			(tedixCreditsOff(policy) ||
				(afterTenant && !tedixFallbackAllowed(policy)))
		)
			continue;
		for (const entry of entries) {
			if (!offeredInChat(entry) || entry.governance.routingMode !== "fixed")
				continue;
			if (
				ownOnly &&
				(entry.payer !== "tenant" ||
					(source.apiKey &&
						!providerKeyFor(
							{ [id]: source },
							source.apiKey.vendor,
							entry.modelId,
						)))
			)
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
			const selected = gateway
				? kernelGatewayChatModel(env, scoped, entry.ref, gateway)
				: selectKernelModel(
						env,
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
		if (payerOf(primaryRef) === "tenant")
			route.ownProviderError = (error) => {
				let cause = error;
				for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
					// The planner's own time limit is how a silent provider ends here.
					const failure =
						ownProviderFailure(cause) ??
						(cause.name === "TimeoutError" ? "unavailable" : null);
					if (failure)
						return new OwnProviderFailedError(primaryRef, failure, cause);
					cause = cause.cause;
				}
				return findOwnProviderFailedError(error);
			};
		route.retryModel = async (reason = "provider_unavailable") => {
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
					reason,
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
		transport = kernelAzureModel(env, gatewayContext, registered.modelId);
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
