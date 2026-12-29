import { applyChatModelPreferences } from "@tedix/api-contract/schemas/model-catalog-preferences";
import {
	evaluateModelCatalog,
	type ModelCatalogEntitlementInput,
	type ModelCatalogProjection,
	type ModelCatalogTier,
} from "@tedix/api-contract/schemas/model-catalog-projection";
import { enabledChatProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { DbClient } from "@tedix/db/client";
import { getEffectiveInferencePolicies } from "@tedix/db/queries/billing/inference-policies";
import {
	getPublishedModelCatalogRelease,
	getOrganizationChatModelPreferences,
	catalogForRunnerPolicy,
} from "@tedix/db/queries/model-catalog";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import type { Tedi } from "@tedix/db/schema/tedis";
import { resolveAiGatewayAdmissionPolicy } from "./ai-gateway-admission-policy";
import {
	type ModelCatalogEnv,
	providerModelDetails,
	wiredProviders,
} from "./model-catalog-providers";
import {
	buildRouting,
	buildSelections,
	personChatDefaultModelRef,
} from "./model-catalog-selections";
import { providersOverSpendLimit } from "./model-catalog-spend-limits";

function allowedTiers(
	policy: { allowedModelTiers?: readonly ModelCatalogTier[] } | undefined,
): readonly ModelCatalogTier[] | null {
	return policy?.allowedModelTiers ?? null;
}

function entitlementInput(
	entitlement: Awaited<ReturnType<typeof getRuntimeEntitlement>>,
	nowMs: number,
): ModelCatalogEntitlementInput {
	if (!entitlement) {
		return {
			configured: false,
			active: false,
			status: null,
			code: "entitlement_not_configured",
		};
	}
	// The admission path's exact ladder: a non-trial/active status is
	// `entitlement_inactive`, and a lapsed effective period on an otherwise
	// admitting status is `entitlement_period_inactive`.
	if (entitlement.status !== "trial" && entitlement.status !== "active") {
		return {
			configured: true,
			active: false,
			status: entitlement.status,
			code: "entitlement_inactive",
		};
	}
	if (!runtimeEntitlementIsActive(entitlement, nowMs)) {
		return {
			configured: true,
			active: false,
			status: entitlement.status,
			code: "entitlement_period_inactive",
		};
	}
	return {
		configured: true,
		active: true,
		status: entitlement.status,
		code: null,
	};
}

interface ModelCatalogProjectionInput {
	db: DbClient;
	env: ModelCatalogEnv;
	/**
	 * Organization the projection is scoped to. When a tedi is in scope this is
	 * the TEDI's organization — the entitlement and org policy that actually gate
	 * its inference — which a platform-admin cross-org read must not confuse with
	 * the caller's own org.
	 */
	organizationId: string;
	/** Already authorized by the caller (requireTediAccess). */
	tedi: Tedi | null;
	includeDenied: boolean;
	nowMs?: number;
	runnerPolicy?: OrganizationRunnerPolicy;
}

/**
 * Read the same catalog, entitlement, and policy sources the runtime uses,
 * evaluate the catalog, and explain which models each selection resolves to.
 * Provider wiring is projected as presence only; env credentials and resolved
 * tedi configuration are never copied into the response.
 */
export async function buildModelCatalogProjection(
	input: ModelCatalogProjectionInput,
): Promise<ModelCatalogProjection> {
	const nowMs = input.nowMs ?? Date.now();
	const [published, runnerPolicy, entitlement, policySources, preferences] =
		await Promise.all([
			getPublishedModelCatalogRelease(input.db),
			input.runnerPolicy ??
				getOrganizationRunnerPolicy(input.db, input.organizationId),
			getRuntimeEntitlement(input.db, input.organizationId),
			getEffectiveInferencePolicies(
				input.db,
				input.organizationId,
				input.tedi?.id ?? null,
			),
			getOrganizationChatModelPreferences(input.db, input.organizationId),
		]);
	// The organization's enabled providers, then its hidden models and order,
	// applied once so every chat picker reads the same list.
	const providers = Object.fromEntries(
		orderedProviders(
			effectiveProviders(runnerPolicy),
			runnerPolicy?.sourceOrder,
		),
	);
	const platformCatalog = catalogForRunnerPolicy(
		published.catalog,
		runnerPolicy,
	);
	const catalog = {
		...platformCatalog,
		entries: applyChatModelPreferences(platformCatalog.entries, preferences),
	};
	const hiddenByOrganization = new Set(preferences?.hiddenRefs ?? []);
	const policy = policySources
		? resolveAiGatewayAdmissionPolicy(policySources)
		: {};

	const wired = wiredProviders(input.env, providers);
	const evaluated = evaluateModelCatalog(catalog.entries, {
		wiredProviders: wired,
		entitlement: entitlementInput(entitlement, nowMs),
		tedi: input.tedi
			? {
					allowedTiers: allowedTiers(policy.tedi),
					runtimeProviders: enabledChatProviders(providers),
				}
			: null,
		// No caller-scoped model grant source is wired here. The procedure’s
		// two-plane guard owns access; it does not supply per-model caller grants.
		// Null → the check reports `not_configured` instead of silently allowing
		// every ref.
		callerAuthorityModelRefs: null,
		spendLimitReached: await providersOverSpendLimit({
			db: input.db,
			organizationId: input.organizationId,
			providers,
			entries: catalog.entries,
			nowMs,
		}),
	}).map((model) => {
		const presentation = preferences?.presentationByRef?.[model.ref];
		return {
			...model,
			...providerModelDetails(providers, model),
			...(hiddenByOrganization.has(model.ref)
				? { hiddenByOrganization: true }
				: {}),
			...(presentation ? { presentation } : {}),
		};
	});

	const selections = await buildSelections({
		db: input.db,
		tedi: input.tedi,
		models: evaluated,
		catalog: catalog.entries,
	});

	return {
		catalogVersion: published.version,
		models: input.includeDenied
			? evaluated
			: evaluated.filter((model) => model.allowed),
		selections,
		routing: buildRouting(
			selections,
			evaluated,
			input.env.AZURE_CHAT_DEPLOYMENT,
		),
		personChatModelRef:
			runnerPolicy?.newChatModelRef ??
			personChatDefaultModelRef(
				evaluated,
				catalog.defaults?.personChatModelRef,
				runnerPolicy?.newChatModelRef === null ? null : preferences?.defaultRef,
			),
		newChatModelRef: runnerPolicy?.newChatModelRef,
		wiredProviders: [...wired].sort(),
	};
}
