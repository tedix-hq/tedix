import { CHOSEN_MODEL_GONE_MESSAGE } from "./runtime-error-settlement";
import { isVendorKeyModelProvider } from "@tedix/workers-ai/vendor-key";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
/**
 * Per-turn model selection + the final-step stop rule.
 *
 * ONE place where every turn host in this Worker resolves WHICH model runs a
 * turn, so the provider dance (Azure via the BYOK gateway or Workers
 * AI selected by a catalog-validated
 * per-role override on top) can never be re-derived differently in two places.
 * Consumers: the parent `AgentTediDO` (`do.ts`), the conversation facet, the
 * synthesis facet, and the blind-evidence judge facet.
 *
 * It also owns the final-step stop rule, because "how the turn is allowed to
 * end" is the other half of per-turn execution policy: {@link
 * FINAL_STEP_STOP_RULE} is the token stamped onto the harness loop-policy
 * descriptor and {@link finalStepToolChoice} is the live guard that enforces
 * it, so the stamp can never drift from the behaviour.
 *
 * Native Pi owns the turn loop. This module selects the governed model and
 * final-step policy; provider dispatch owns usage accounting.
 */

import { modelForRoute } from "./model-for-route";
import { resolveModelRoute } from "./model-route";
import type { ModelRequestTelemetry } from "./model-request-telemetry";
import { wrapLanguageModel, type LanguageModel } from "ai";
import type { SelectedConversationModelIdentity } from "./turn-model-attribution";
import {
	withModelFallback,
	withModelStreamDeadlines,
	type ModelFallbackOptions,
} from "@tedix/workers-ai/model-fallback";
import type { ProviderBeforeDispatch } from "@tedix/workers-ai/gateway-transport";
import {
	CLOUDFLARE_AUTO_MODEL_REF,
	findCatalogEntry,
	sanitizeModelOverride,
	type AdaptiveRoutingContext,
	type ModelOverride,
} from "@tedix/api-contract/schemas/model-catalog";
import { catalogProviders } from "@tedix/api-contract/utils/runner-providers";
import {
	cloudflareAutoRouterEligible,
	selectWorkersAiModel,
} from "@tedix/workers-ai/model-select";
import { resolveAiStreamDeadlines } from "./ai-request-guard";
import { selectAzureDeployment } from "./azure-deployment-selection";
import { type AigMetadata, type AzureChatEnv } from "./llm";

/**
 * Token for the final-step stop rule the turn loop applies (`toolChoice:
 * "none"` on the last permitted step). Named so the stamped harness loop-policy
 * descriptor and the live guard read the SAME rule — the stamp can never
 * silently drift from the behaviour.
 */
export const FINAL_STEP_STOP_RULE = "toolChoice:none";

/**
 * The model ref a turn runs on before any availability fallback. Turn model
 * selection and attachment handling both read it, so an image is judged
 * against the model that will actually receive it.
 */
export function selectChatModelRef(
	env: AzureChatEnv,
	modelOverride?: ModelOverride | { modelRef?: unknown } | null,
	adaptiveRouting?: AdaptiveRoutingContext | null,
	catalog?: ModelCatalogConfig,
): string {
	return chatModelChoice(env, modelOverride, adaptiveRouting, catalog)
		.primaryRef;
}

function chatModelChoice(
	env: AzureChatEnv,
	modelOverride: ModelOverride | { modelRef?: unknown } | null | undefined,
	adaptiveRouting: AdaptiveRoutingContext | null | undefined,
	catalog: ModelCatalogConfig | undefined,
) {
	// The catalog is already narrowed to the organization's enabled providers.
	const sanitized = sanitizeModelOverride(modelOverride, {
		availableProviders: catalogProviders(catalog),
		catalog: catalog?.entries,
	});
	const deployment = selectAzureDeployment(env, sanitized, catalog?.entries);
	const overrideRef = sanitized?.modelRef;
	if (
		overrideRef?.startsWith("cloudflare/") &&
		overrideRef !== CLOUDFLARE_AUTO_MODEL_REF
	)
		throw new Error("Cloudflare model requires the Auto Router adapter");
	if (modelOverride?.modelRef && !sanitized)
		throw new Error(CHOSEN_MODEL_GONE_MESSAGE);
	if (
		!overrideRef &&
		!findCatalogEntry(`azure-openai/${deployment}`, catalog?.entries)
	)
		throw new Error(
			"Default model is not configured in the trusted model catalog",
		);
	// Only an explicit governed Workers AI selection chooses that provider.
	const useWorkersAI =
		typeof overrideRef === "string" && overrideRef.startsWith("workers-ai/");
	if (
		overrideRef === CLOUDFLARE_AUTO_MODEL_REF &&
		!cloudflareAutoRouterEligible(overrideRef, adaptiveRouting)
	)
		throw new Error(
			"Auto Router violates explicit fixed-model or residency policy",
		);
	const useAuto = cloudflareAutoRouterEligible(
		typeof overrideRef === "string" ? overrideRef : null,
		adaptiveRouting,
	);
	// Per-role model id from the turn override; falls back to the env default.
	const workersAiId = selectWorkersAiModel(
		env.TEDI_WORKERS_AI_MODEL ||
			catalog?.defaults?.workersAiModelRef?.slice("workers-ai/".length) ||
			"",
		typeof overrideRef === "string" ? overrideRef : null,
		catalog?.entries,
	);
	const primaryRef = useAuto
		? CLOUDFLARE_AUTO_MODEL_REF
		: useWorkersAI
			? `workers-ai/${workersAiId}`
			: overrideRef &&
				  /^(?:aws-bedrock|anthropic|openai|google|gateway|local-openai)\//.test(
						overrideRef,
				  )
				? overrideRef
				: `azure-openai/${deployment}`;
	return { primaryRef, deployment, useAuto, useWorkersAI, workersAiId };
}

/** Select the configured model and apply recorded availability fallback when supplied. */
export function selectChatModelForTurn(
	env: AzureChatEnv,
	modelOverride?: ModelOverride | { modelRef?: unknown } | null,
	metadata?: AigMetadata,
	onRequest?: (request: ModelRequestTelemetry) => void,
	adaptiveRouting?: AdaptiveRoutingContext | null,
	beforeDispatch?: ProviderBeforeDispatch,
	promptCacheKey?: string | null,
	fallback?: Pick<ModelFallbackOptions<object>, "load" | "record">,
	catalog?: ModelCatalogConfig,
): { model: LanguageModel; identity: SelectedConversationModelIdentity } {
	const { primaryRef, deployment, useAuto, useWorkersAI, workersAiId } =
		chatModelChoice(env, modelOverride, adaptiveRouting, catalog);
	const route = resolveModelRoute(env, primaryRef, catalog?.entries);
	const model = modelForRoute(
		route,
		metadata,
		onRequest,
		beforeDispatch,
		promptCacheKey,
	);
	const identity = useAuto
		? ({
				provider: "workers-ai",
				model: CLOUDFLARE_AUTO_MODEL_REF,
			} as const)
		: useWorkersAI
			? ({ provider: "workers-ai", model: workersAiId } as const)
			: route.apiType === "aws-bedrock" ||
				  route.apiType === "local-openai" ||
				  isVendorKeyModelProvider(route.apiType)
				? ({ provider: route.apiType, model: route.modelId } as const)
				: route.apiType === "gateway"
					? ({ provider: "gateway", model: route.modelRef } as const)
					: ({ provider: "azure-openai", model: deployment } as const);
	if (
		!fallback ||
		adaptiveRouting?.reproducibility === "fixed-model-required" ||
		adaptiveRouting?.sovereignty === "residency-bound"
	)
		return {
			model: withModelStreamDeadlines(
				model,
				primaryRef,
				resolveAiStreamDeadlines(env.TEDI_AI_REQUEST_TIMEOUT_MS),
				findCatalogEntry(primaryRef, catalog?.entries)?.payer,
			),
			identity,
		};
	return {
		model: withModelFallback(wrapLanguageModel({ model, middleware: [] }), {
			primaryRef,
			deadlines: resolveAiStreamDeadlines(env.TEDI_AI_REQUEST_TIMEOUT_MS),
			load: fallback.load,
			payer: (ref) => findCatalogEntry(ref, catalog?.entries)?.payer ?? "tedix",
			tedixIncluded: catalog?.providerFallback === "tedix_included",
			resolve: (modelRef) => {
				if (!findCatalogEntry(modelRef, catalog?.entries)) return null;
				if (
					modelRef === CLOUDFLARE_AUTO_MODEL_REF &&
					!cloudflareAutoRouterEligible(modelRef, adaptiveRouting)
				)
					return null;
				const candidate = modelForRoute(
					resolveModelRoute(env, modelRef, catalog?.entries),
					metadata,
					onRequest,
					beforeDispatch,
					promptCacheKey,
				);
				return wrapLanguageModel({ model: candidate, middleware: [] });
			},
			record: async (step) => {
				await fallback.record(step);
				const next = findCatalogEntry(step.to, catalog?.entries)!;
				Object.assign(identity, {
					provider:
						next.provider === "cloudflare" ? "workers-ai" : next.provider,
					model: next.provider === "cloudflare" ? step.to : next.modelId,
				});
			},
		}),
		identity,
	};
}

/**
 * A judge pins a calibrated model from the organization's Providers catalog.
 * Only a named equivalent can replace a pin missing from the turn's catalog.
 * Once selected, the turn keeps that model through admission and dispatch;
 * the chat fallback ladder never applies to a verdict.
 */
export function selectJudgeModelForTurn(
	env: AzureChatEnv,
	metadata?: AigMetadata,
	beforeDispatch?: ProviderBeforeDispatch,
	catalog?: ModelCatalogConfig,
) {
	const policy = catalog?.judge;
	const pinnedRef =
		policy?.modelRef ??
		(env.TEDI_JUDGE_MODEL_REF?.trim() || CLOUDFLARE_AUTO_MODEL_REF);
	const equivalentRef = policy?.equivalentModelRef;
	const selected =
		findCatalogEntry(pinnedRef, catalog?.entries) ??
		(equivalentRef
			? findCatalogEntry(equivalentRef, catalog?.entries)
			: undefined);
	if (!selected)
		throw new Error(
			`Judge model ${pinnedRef} is unavailable in the organization's Providers${equivalentRef ? `; approved equivalent ${equivalentRef} is also unavailable` : ""}`,
		);
	if (
		policy &&
		(selected.ref === CLOUDFLARE_AUTO_MODEL_REF ||
			selected.governance.routingMode !== "fixed")
	)
		throw new Error(`Judge model ${selected.ref} must be a fixed model`);
	try {
		return selectChatModelForTurn(
			env,
			{ modelRef: selected.ref },
			metadata,
			undefined,
			undefined,
			beforeDispatch,
			undefined,
			undefined,
			catalog,
		);
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		throw new Error(`Judge model ${selected.ref} is unavailable: ${reason}`, {
			cause,
		});
	}
}

/**
 * Concrete form of {@link FINAL_STEP_STOP_RULE}: on the LAST permitted step
 * (`stepNumber >= maxSteps - 1`) force `toolChoice: "none"` so the turn always
 * ends with a synthesized TEXT answer instead of a dangling tool-only stop —
 * which otherwise surfaces as `empty_assistant_message` / `run.failed`. Called
 * by native Pi provider preparation before dispatch.
 */
export function finalStepToolChoice(
	stepNumber: number,
	maxSteps: number,
): { toolChoice: "none" } | undefined {
	return stepNumber >= maxSteps - 1 ? { toolChoice: "none" } : undefined;
}
