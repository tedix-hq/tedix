import {
	type ModelCatalogEntry,
	findCatalogEntry,
	PLATFORM_DEFAULT_MODEL_REF,
} from "@tedix/api-contract/schemas/model-catalog";
import { chatDefaultModelRef } from "@tedix/api-contract/schemas/model-catalog-preferences";
import {
	MODEL_CATALOG_SOURCES,
	type ModelCatalogModel,
	type ModelCatalogRouting,
	type ModelCatalogSelection,
} from "@tedix/api-contract/schemas/model-catalog-projection";
import type { DbClient } from "@tedix/db/client";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	rawChatModelOverride,
	tediModelChoice,
} from "../lib/tedi-model-overrides";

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

/**
 * The published chat default for a person's turn, or null when none is
 * published, or this organization or tedi may not use it.
 */
export function personChatDefaultModelRef(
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

export async function buildSelections(args: {
	db: DbClient;
	tedi: Tedi | null;
	models: readonly ModelCatalogModel[];
	catalog: readonly ModelCatalogEntry[];
}): Promise<ModelCatalogSelection[]> {
	const selections: ModelCatalogSelection[] = [];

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

	// Kernel/Home conversations resolve their model from KERNEL_MODEL_REF.
	// There is no per-user preference store on that path.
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

	const choice = tediModelChoice(args.tedi.runtimeOverrides, args.catalog);
	const explicitRef = choice?.ref ?? null;
	const rawOverride = rawChatModelOverride(args.tedi.runtimeOverrides);
	selections.push({
		kind: "tedi_explicit",
		slot: "chat",
		scope: "tedi",
		status: explicitRef ? "set" : "unset",
		modelRef: explicitRef,
		source: MODEL_CATALOG_SOURCES.tediExplicit,
		detail: choice?.gone
			? "This model ran on the organization's own provider and is gone. The tedi stops until someone chooses another; nothing moves to Tedix credits."
			: explicitRef
				? "A whole-tedi model pin. It beats the runtime profile and forces the cron and observer slots to fall back onto it."
				: rawOverride
					? `A model pin is STORED (\`${rawOverride}\`) but does not name a catalog model, so it is discarded at selection time and the tedi silently falls back to its runtime profile or the env default. Repin using a ref from \`models\`.`
					: "No per-tedi model pin is set; selection falls through to the runtime profile.",
		...verdictFor(args.models, explicitRef),
	});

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
export function buildRouting(
	selections: readonly ModelCatalogSelection[],
	models: readonly ModelCatalogModel[],
	azureChatDeployment: string | undefined,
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
			detail: azureChatDeployment?.trim()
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
