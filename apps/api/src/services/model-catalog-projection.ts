import {
	getPublishedModelCatalog,
	getOrganizationChatModelPreferences,
} from "@tedix/db/queries/model-catalog";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import {
	modelsDevProviderFor,
	modelsDevModelIdForApiKey,
} from "@tedix/api-contract/utils/models-dev";
import {
	enabledChatProviders,
	gatewayForModelRef,
	organizationModelCatalog,
	providerKeyCandidates,
	providerKeyFor,
} from "@tedix/api-contract/utils/runner-providers";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import {
	applyChatModelPreferences,
	chatDefaultModelRef,
} from "@tedix/api-contract/schemas/model-catalog-preferences";
/**
 * Model-catalog projection service: read the CANONICAL inputs, hand them to the
 * pure engine, and shape the selections.
 *
 * Every read below is the same helper the enforcing path uses — this service
 * owns no entitlement, policy, or model state of its own:
 *
 *   entitlement  → getRuntimeEntitlement + runtimeEntitlementIsActive
 *                  (authorizeRuntimeInference reads exactly these)
 *   tier policy  → getEffectiveInferencePolicies + resolveAiGatewayAdmissionPolicy
 *   tedi pin     → chatModelRefFromRuntimeOverrides (what tedis.getModelPolicy returns)
 *   profile      → getRuntimeProfileById → config.modelPolicy
 *   providers    → getOrganizationProviders → organizationModelCatalog
 *                  (the runtime narrows its catalog the same way)
 *
 * SECRETS: provider wiring is projected as presence booleans only. No env value
 * is copied into the response, and the resolved-tedi-config path
 * (`apps/tedi/src/resolve.ts`, which merges plaintext provider keys into the
 * same object as `runtimeProfileConfig`) is deliberately NOT used as a source.
 */

import {
	type ModelCatalogEntry,
	findCatalogEntry,
	PLATFORM_DEFAULT_MODEL_REF,
	type ModelProviderId,
} from "@tedix/api-contract/schemas/model-catalog";
import {
	evaluateModelCatalog,
	MODEL_CATALOG_SOURCES,
	type ModelCatalogEntitlementInput,
	type ModelCatalogModel,
	type ModelCatalogProjection,
	type ModelCatalogRouting,
	type ModelCatalogSelection,
	type ModelCatalogTier,
} from "@tedix/api-contract/schemas/model-catalog-projection";
import type { DbClient } from "@tedix/db/client";
import {
	resolveBedrockGateway,
	type BedrockEnv,
} from "@tedix/workers-ai/gateway-transport";
import { getEffectiveInferencePolicies } from "@tedix/db/queries/billing/inference-policies";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	chatModelRefFromRuntimeOverrides,
	rawChatModelOverride,
} from "../lib/tedi-model-overrides";
import { resolveAiGatewayAdmissionPolicy } from "./ai-gateway-admission-policy";

/**
 * Env fields the projection reads. Every one is a Worker `var` (public in
 * `wrangler.jsonc`) except the two gateway credentials, which are read ONLY
 * through `Boolean(...)` — their values never leave this function.
 */
export interface ModelCatalogEnv extends Omit<BedrockEnv, "AI"> {
	AI?: unknown;
	AZURE_OPENAI_RESOURCE?: string;
	AZURE_OPENAI_BASE_URL?: string;
	AZURE_CHAT_DEPLOYMENT?: string;
}

/**
 * Which providers the SERVING Worker can actually reach, derived from presence
 * checks only. Azure needs the authenticated gateway plus either Tedix's own
 * resource/base URL and deployment or the organization's own Azure key, which
 * brings its resource; Workers AI
 * needs only the `AI` binding. Anthropic, OpenAI and Google (the Gemini API)
 * need only the gateway: they run on an organization's own key, which its
 * providers config adds.
 * `google-vertex` is declared in the provider enum but wired nowhere.
 */
export function wiredProviders(
	env: ModelCatalogEnv,
	providers?: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	const wired = new Set<ModelProviderId>();
	const gatewayByok = Boolean(
		env.AI_GATEWAY_ACCOUNT_ID?.trim() &&
		env.AI_GATEWAY_LLM_ID?.trim() &&
		env.CF_AI_GATEWAY_TOKEN?.trim(),
	);
	const azureEndpoint = Boolean(
		env.AZURE_OPENAI_RESOURCE?.trim() || env.AZURE_OPENAI_BASE_URL?.trim(),
	);
	if (
		gatewayByok &&
		((azureEndpoint && Boolean(env.AZURE_CHAT_DEPLOYMENT?.trim())) ||
			(providers && providerKeyFor(providers, "azure-openai")))
	) {
		wired.add("azure-openai");
	}
	if (resolveBedrockGateway(env as BedrockEnv)) wired.add("aws-bedrock");
	if (env.AI) wired.add("workers-ai");
	if (gatewayByok) {
		wired.add("cloudflare");
		wired.add("anthropic");
		wired.add("openai");
		wired.add("google");
	}
	return wired;
}

const usd = (value: number) =>
	`$${value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)}`;

type SpendQuery = ReturnType<typeof providerKeySpendAttribution>;

/**
 * Refs whose own key or gateway reached its monthly spend limit: the same
 * rule and spend read as admission, so the picker names what a send would
 * refuse. Admission falls through to the next key of a vendor after a spend
 * refusal, so a model is blocked only when every key that could run it is at
 * or over its limit. Providers without a limit are not read.
 */
export async function providersOverSpendLimit(input: {
	db: DbClient;
	organizationId: string;
	providers: RunnerProviders;
	entries: readonly ModelCatalogEntry[];
	nowMs: number;
}): Promise<Map<string, { detail: string }>> {
	const since = providerKeySpendMonthStart(new Date(input.nowMs));
	const spendOf = new Map<string, Promise<number>>();
	const spent = (cacheKey: string, query: SpendQuery) => {
		let pending = spendOf.get(cacheKey);
		if (!pending) {
			pending = sumProviderKeySpend(input.db, {
				...query,
				organizationId: input.organizationId,
				since,
			}).then((total) => total.costUsd);
			spendOf.set(cacheKey, pending);
		}
		return pending;
	};
	const blocked = new Map<string, { detail: string }>();
	await Promise.all(
		input.entries.map(async (entry) => {
			type Owner = { id: string; name: string; limit?: number };
			let owners: Array<{ owner: Owner; query: SpendQuery }>;
			const gateway = gatewayForModelRef(input.providers, entry.ref);
			if (gateway) {
				owners = [
					{
						owner: {
							id: gateway.id,
							name: gateway.provider.name,
							limit: gateway.provider.monthlySpendLimitUsd,
						},
						query: {
							provider: "tenant",
							providerResource: null,
							gatewayProviderId: gateway.id,
						},
					},
				];
			} else if (
				entry.provider === "aws-bedrock" ||
				entry.provider === "azure-openai" ||
				entry.provider === "anthropic" ||
				entry.provider === "openai" ||
				entry.provider === "google" ||
				(entry.provider === "workers-ai" && entry.modelId.startsWith("@cf/"))
			) {
				owners = providerKeyCandidates(
					input.providers,
					entry.provider,
					entry.modelId,
				).flatMap((found) => {
					const key = found.provider.apiKey;
					return key
						? [
								{
									owner: {
										id: found.id,
										name: found.provider.name,
										limit: found.provider.monthlySpendLimitUsd,
									},
									query: providerKeySpendAttribution(
										input.providers,
										found.id,
										key,
									),
								},
							]
						: [];
				});
			} else return;
			if (!owners.length) return;
			const over: Array<{ owner: Owner & { limit: number }; costUsd: number }> =
				[];
			for (const { owner, query } of owners) {
				if (owner.limit === undefined) return;
				const costUsd = await spent(owner.id, query);
				if (costUsd < owner.limit) return;
				over.push({ owner: { ...owner, limit: owner.limit }, costUsd });
			}
			const { owner, costUsd } = over[0]!;
			blocked.set(entry.ref, {
				detail: `${owner.name} reached its monthly spend limit of ${usd(owner.limit)}: ${usd(costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			});
		}),
	);
	return blocked;
}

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

function verdictFor(
	models: readonly ModelCatalogModel[],
	ref: string | null,
): Pick<ModelCatalogSelection, "allowed" | "selectable" | "deniedBy"> {
	if (!ref) return { allowed: null, selectable: null, deniedBy: null };
	const model = models.find((candidate) => candidate.ref === ref);
	// A ref that is not in the catalog cannot be evaluated by the chain. It is
	// reported as `allowed: null` (no verdict), never `false` (a denial we did
	// not make) — the selection's own `detail` carries why.
	if (!model) return { allowed: null, selectable: null, deniedBy: null };
	return {
		allowed: model.allowed,
		selectable: model.selectable,
		deniedBy: model.deniedBy,
	};
}

export interface ModelCatalogProjectionInput {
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
}

/** Resolve vendor details without returning a gateway address, headers or secret references. */
function providerModelDetails(
	providers: RunnerProviders,
	model: ModelCatalogModel,
): Pick<ModelCatalogModel, "gatewayPrice" | "modelsDev"> {
	if (model.provider === "azure-openai") {
		const key = providerKeyFor(providers, model.provider, model.modelId)
			?.provider.apiKey;
		const modelId = modelsDevModelIdForApiKey(key, model.modelId);
		return modelId === model.modelId
			? {}
			: { modelsDev: { provider: model.provider, modelId } };
	}
	if (model.provider !== "gateway") return {};
	const gateway = gatewayForModelRef(providers, model.ref);
	if (!gateway) return {};
	const provider = modelsDevProviderFor(gateway.provider);
	const cost = gateway.provider.models[gateway.model]?.cost;
	return {
		...(provider ? { modelsDev: { provider, modelId: gateway.model } } : {}),
		...(cost?.input !== undefined && cost.output !== undefined
			? {
					gatewayPrice: {
						inputUsdPerMillion: cost.input,
						outputUsdPerMillion: cost.output,
					},
				}
			: {}),
	};
}

export async function buildModelCatalogProjection(
	input: ModelCatalogProjectionInput,
): Promise<ModelCatalogProjection> {
	const nowMs = input.nowMs ?? Date.now();
	const [published, providers, entitlement, policySources, preferences] =
		await Promise.all([
			getPublishedModelCatalog(input.db),
			getOrganizationProviders(input.db, input.organizationId),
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
	const platformCatalog = organizationModelCatalog(published, providers);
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
		env: input.env,
		tedi: input.tedi,
		models: evaluated,
		catalog: catalog.entries,
	});

	return {
		models: input.includeDenied
			? evaluated
			: evaluated.filter((model) => model.allowed),
		selections,
		routing: buildRouting(selections, evaluated, input.env),
		personChatModelRef: personChatDefaultModelRef(
			evaluated,
			catalog.defaults?.personChatModelRef,
			preferences?.defaultRef,
		),
		wiredProviders: [...wired].sort(),
	};
}

/**
 * The published chat default for a person's turn, or null when none is
 * published, or this organization or tedi may not use it.
 */
function personChatDefaultModelRef(
	models: readonly ModelCatalogModel[],
	platformRef: string | undefined,
	organizationRef: string | null | undefined,
): string | null {
	const usable = new Set(
		models
			.filter((model) => model.allowed && model.selectable)
			.map((model) => model.ref),
	);
	return chatDefaultModelRef(usable, platformRef, {
		hiddenRefs: [],
		order: [],
		defaultRef: organizationRef,
	});
}

async function buildSelections(args: {
	db: DbClient;
	env: ModelCatalogEnv;
	tedi: Tedi | null;
	models: readonly ModelCatalogModel[];
	catalog: readonly ModelCatalogEntry[];
}): Promise<ModelCatalogSelection[]> {
	const selections: ModelCatalogSelection[] = [];

	// ── org default ──────────────────────────────────────────────────────────
	// The platform default is deployment-scoped, not an organization setting.
	const orgDefaultRef =
		findCatalogEntry(PLATFORM_DEFAULT_MODEL_REF, args.catalog)?.ref ?? null;
	selections.push({
		kind: "org_default",
		slot: "chat",
		scope: "deployment",
		status: orgDefaultRef ? "set" : "unset",
		modelRef: orgDefaultRef,
		source: MODEL_CATALOG_SOURCES.orgDefault,
		detail:
			"Azure terra is the platform default when no model has been chosen.",
		...verdictFor(args.models, orgDefaultRef),
	});

	// ── user conversational preference ───────────────────────────────────────
	// Structurally absent: no user-preference store is read by any model
	// selection path. `user_configs` exists in D1 but has no caller, no contract,
	// and no model namespace/key convention, and kernel/Home conversations
	// resolve their model from `KERNEL_MODEL_REF` (a Worker var), not a user row.
	selections.push({
		kind: "user_conversational",
		slot: "chat",
		scope: "user",
		status: "unsupported",
		modelRef: null,
		source: MODEL_CATALOG_SOURCES.userConversational,
		detail:
			"No per-user conversational model preference is stored or read anywhere in this build. Kernel/Home turns resolve their model from the KERNEL_MODEL_REF Worker var, not from a user row, so this selection is UNSUPPORTED rather than unset.",
		allowed: null,
		selectable: null,
		deniedBy: null,
	});

	if (!args.tedi) return selections;

	// ── tedi explicit ────────────────────────────────────────────────────────
	const explicitRef = chatModelRefFromRuntimeOverrides(
		args.tedi.runtimeOverrides,
		args.catalog,
	);
	const rawOverride = rawChatModelOverride(args.tedi.runtimeOverrides);
	selections.push({
		kind: "tedi_explicit",
		slot: "chat",
		scope: "tedi",
		status: explicitRef ? "set" : "unset",
		modelRef: explicitRef,
		source: MODEL_CATALOG_SOURCES.tediExplicit,
		detail: explicitRef
			? "A whole-tedi model pin. It beats the runtime profile and forces the cron and observer slots to fall back onto it."
			: rawOverride
				? `A model pin is STORED (\`${rawOverride}\`) but does not name a catalog model, so it is discarded at selection time and the tedi silently falls back to its runtime profile or the env default. Repin using a ref from \`models\`.`
				: "No per-tedi model pin is set; selection falls through to the runtime profile.",
		...verdictFor(args.models, explicitRef),
	});

	// ── tedi inherited + utility slots ───────────────────────────────────────
	const modelPolicy = await resolveProfileModelPolicy(args.db, args.tedi);
	const inheritedRef =
		modelPolicy.authorized && modelPolicy.resolved
			? (policyRef(modelPolicy.policy?.chatModelRef, args.catalog) ??
				orgDefaultRef)
			: null;
	selections.push({
		kind: "tedi_inherited",
		slot: "chat",
		scope: "tedi",
		status: inheritedRef ? "set" : "unset",
		modelRef: inheritedRef,
		source: MODEL_CATALOG_SOURCES.tediInherited,
		detail: inheritedRef
			? `Inherited from the tedi's runtime profile. ${explicitRef ? "It is OVERRIDDEN by the per-tedi pin above." : "It steers the chat slot unless a per-tedi pin is set."}`
			: modelPolicy.detail,
		...verdictFor(args.models, inheritedRef),
	});

	const cronRef =
		explicitRef ??
		(modelPolicy.authorized && modelPolicy.resolved
			? (policyRef(modelPolicy.policy?.cronModelRef, args.catalog) ??
				orgDefaultRef)
			: null);
	selections.push({
		kind: "utility",
		slot: "cron",
		scope: "tedi",
		status: cronRef ? "set" : "unset",
		modelRef: cronRef,
		source: explicitRef
			? MODEL_CATALOG_SOURCES.tediExplicit
			: MODEL_CATALOG_SOURCES.utilityCron,
		detail: explicitRef
			? "Scheduled turns follow the per-tedi pin: an explicit pin returns null surface refs, so every slot resolves onto it."
			: cronRef
				? "Scheduled (cron / trusted-scheduler) turns run this model; absent it falls back to the chat ref."
				: "No cron model ref is set; scheduled turns fall back to the chat ref.",
		...verdictFor(args.models, cronRef),
	});

	const observerRef =
		explicitRef ??
		(modelPolicy.authorized && modelPolicy.resolved
			? (policyRef(modelPolicy.policy?.observerModelRef, args.catalog) ??
				orgDefaultRef)
			: null);
	selections.push({
		kind: "utility",
		slot: "observer",
		scope: "tedi",
		status: observerRef ? "set" : "unset",
		modelRef: observerRef,
		source: MODEL_CATALOG_SOURCES.utilityObserver,
		detail: observerRef
			? "The post-turn observer/reflector runs this model."
			: "No observer model ref is set. The observer deliberately does NOT inherit the chat ref — it falls back to the Agent runtime Worker's own observer env deployment, which this control-plane read cannot see.",
		...verdictFor(args.models, observerRef),
	});

	return selections;
}

/** Only published catalog refs can steer the runtime. */
function policyRef(
	value: unknown,
	catalog: readonly ModelCatalogEntry[],
): string | null {
	return typeof value === "string" && findCatalogEntry(value, catalog)
		? value
		: null;
}

/**
 * Read the tedi's runtime profile model policy with an explicit OWNERSHIP
 * predicate. `runtime_profiles.organization_id` is nullable, so a row is only
 * usable here when it is genuinely ownerless (NULL) or owned by this tedi's
 * organization — a `scope: "system"` row is NOT assumed ownerless, because a
 * system-scoped row can still carry an owning organization.
 */
async function resolveProfileModelPolicy(
	db: DbClient,
	tedi: Tedi,
): Promise<{
	policy: ModelPolicy | undefined;
	detail: string;
	authorized: boolean;
	resolved: boolean;
}> {
	if (!tedi.runtimeProfileId) {
		return {
			policy: undefined,
			authorized: true,
			resolved: false,
			detail:
				"The tedi is not bound to a runtime profile, so no inherited model ref exists.",
		};
	}
	const profile = await getRuntimeProfileById(db, tedi.runtimeProfileId);
	if (!profile) {
		return {
			policy: undefined,
			authorized: true,
			resolved: false,
			detail: `The tedi's runtime_profile_id (\`${tedi.runtimeProfileId}\`) does not resolve to a row, so no inherited model ref exists.`,
		};
	}
	if (
		profile.organizationId !== null &&
		profile.organizationId !== tedi.organizationId
	) {
		return {
			policy: undefined,
			authorized: false,
			resolved: false,
			detail: `The tedi's runtime profile is owned by a different organization (\`${profile.organizationId}\`); its model policy is not projected across the tenant boundary.`,
		};
	}
	const policy = profile.config?.modelPolicy as ModelPolicy | undefined;
	return {
		policy,
		authorized: true,
		resolved: true,
		detail: policy
			? "The tedi's runtime profile carries no chat model ref, so the chat slot falls back to the env default."
			: "The tedi's runtime profile carries no modelPolicy, so the chat slot falls back to the env default.",
	};
}

/**
 * The effective routing explanation for the chat slot. Precedence is exactly
 * `tedis.getModelPolicy`'s: per-tedi pin, then runtime profile, then the env
 * default deployment. The per-user preference kind never participates because
 * nothing stores it.
 */
function buildRouting(
	selections: readonly ModelCatalogSelection[],
	models: readonly ModelCatalogModel[],
	env: ModelCatalogEnv,
): ModelCatalogRouting {
	const chat = selections.filter((selection) => selection.slot === "chat");
	const byKind = (kind: ModelCatalogSelection["kind"]) =>
		chat.find((selection) => selection.kind === kind) ?? null;

	const winner =
		[byKind("tedi_explicit"), byKind("tedi_inherited"), byKind("org_default")]
			.filter((selection): selection is ModelCatalogSelection =>
				Boolean(selection),
			)
			.find((selection) => selection.modelRef !== null) ?? null;

	if (!winner || !winner.modelRef) {
		return {
			slot: "chat",
			modelRef: null,
			selectedBy: null,
			detail: env.AZURE_CHAT_DEPLOYMENT?.trim()
				? "No selection resolves a chat model ref."
				: "No chat model ref resolves at any layer: no per-tedi pin, no runtime profile ref, and the serving Worker has no AZURE_CHAT_DEPLOYMENT default.",
			allowed: null,
			selectable: null,
			deniedBy: null,
		};
	}

	const verdict = verdictFor(models, winner.modelRef);
	const model = models.find((model) => model.ref === winner.modelRef);
	const precedence =
		winner.kind === "tedi_explicit"
			? "the per-tedi pin (highest precedence)"
			: winner.kind === "tedi_inherited"
				? "the tedi's runtime profile (no per-tedi pin is set)"
				: "the serving Worker's deployment default (no tedi-scoped selection is set)";
	return {
		slot: "chat",
		modelRef: winner.modelRef,
		selectedBy: winner.kind,
		detail: model
			? `Chat turns use ${model.label}, selected by ${precedence}.${
					verdict.deniedBy
						? ` The filter chain DENIES this ref (${verdict.deniedBy.reason}), so the turn is refused or degrades rather than running it.`
						: ""
				}`
			: `Chat turns use an unlisted model, selected by ${precedence}. This model is not in the cognition catalog, so the filter chain returns no verdict for it.`,
		...verdict,
	};
}
