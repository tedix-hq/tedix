import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
/**
 * Per-tedi chat-model override normalization.
 *
 * Lives in `lib/` (not beside the tedis router) because two callers need it and
 * only one of them is a router: `tedis.getModelPolicy` — the contract the Agent
 * runtime DO reads to pick its model — and the model-catalog projection, which
 * must report the tedi's EXPLICIT selection from the same parse the enforcer
 * uses. A projection with its own copy of this normalization would drift from
 * what actually steers the runtime.
 */

import {
	type TurnModelSelection,
	TurnModelSelectionSchema,
} from "@tedix/api-contract/schemas/automation-events";
import {
	type ModelCatalogEntry,
	PLATFORM_DEFAULT_MODEL_REF,
	findCatalogEntry,
	parseModelRef,
} from "@tedix/api-contract/schemas/model-catalog";
import {
	ownModelChoiceGone,
	ownModelName,
} from "@tedix/api-contract/schemas/model-fallback";
import { ownChatDefaultRef } from "@tedix/api-contract/schemas/model-catalog-preferences";
import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";
import type { DbClient } from "@tedix/db/client";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { RuntimeProfile } from "@tedix/db/schema/control-plane";

export function tediProfileModelPolicy(
	tedi: Pick<Tedi, "organizationId">,
	profile: RuntimeProfile | null,
) {
	return profile &&
		(profile.organizationId === null ||
			profile.organizationId === tedi.organizationId)
		? (profile.config?.modelPolicy as ModelPolicy | undefined)
		: undefined;
}

/**
 * What a tedi runs on when nothing else is chosen. Only a local copy of Tedix
 * lists models on this computer; the first one is what its chats start with.
 */
export function defaultTediModel(catalog: readonly ModelCatalogEntry[]) {
	return (
		findCatalogEntry(PLATFORM_DEFAULT_MODEL_REF, catalog) ??
		catalog.find(({ provider }) => provider === "local-openai")
	);
}

/** The published model selected by the runtime's primary chat policy. */
export function tediPrimaryModel(
	tedi: Pick<Tedi, "organizationId" | "runtimeOverrides">,
	profile: RuntimeProfile | null,
	catalog: readonly ModelCatalogEntry[],
): { ref: string; label: string; gone?: true } | undefined {
	const choice = tediModelChoice(tedi.runtimeOverrides, catalog);
	if (choice?.gone)
		return {
			ref: choice.ref,
			label:
				findCatalogEntry(choice.ref, catalog)?.label ??
				ownModelName(choice.ref),
			gone: true,
		};
	const inherited = tediProfileModelPolicy(tedi, profile)?.chatModelRef;
	return (
		(choice ? findCatalogEntry(choice.ref, catalog) : undefined) ??
		(inherited ? findCatalogEntry(inherited, catalog) : undefined) ??
		defaultTediModel(catalog)
	);
}

/**
 * The per-tedi chat model from `runtimeOverrides.agents.defaults.model` (what
 * the dashboard and `tedis.update` write): a canonical catalog ref, or null
 * when it is absent or names no known model, so the profile policy applies
 * instead of a deployment the environment can't serve. A choice on the
 * organization's own provider is kept when it is `gone`: the turn then stops
 * and says so, instead of moving to a model that uses Tedix credits.
 */
export function tediModelChoice(
	runtimeOverrides: Record<string, unknown> | null | undefined,
	catalog: readonly ModelCatalogEntry[] = [],
): { ref: string; gone?: true } | null {
	const model = (
		runtimeOverrides as {
			agents?: {
				defaults?: { model?: { primary?: unknown; ownRef?: unknown } };
			};
		} | null
	)?.agents?.defaults?.model;
	const ref = model?.primary;
	if (typeof ref !== "string" || !parseModelRef(ref)) return null;
	const entry = findCatalogEntry(ref, catalog);
	if (ownModelChoiceGone(ref, model?.ownRef, entry)) return { ref, gone: true };
	return entry ? { ref } : null;
}

/**
 * What the runtime is told to run for a choice that is gone. No catalog has
 * this gateway, so the turn stops with the plain message, also when Tedix
 * offers a model of the same name.
 */
function runtimeModelRef(choice: { ref: string; gone?: true }): string {
	return choice.gone && !gatewayProviderOfRef(choice.ref)
		? `gateway/none/${ownModelName(choice.ref)}`
		: choice.ref;
}

/** The organization's default when it is on its own AI, as the runtime runs it. */
export function ownDefaultRuntimeRef(
	preferences: Parameters<typeof ownChatDefaultRef>[0],
	catalog: readonly ModelCatalogEntry[],
): string | null {
	const ref = ownChatDefaultRef(preferences);
	return (
		ref &&
		runtimeModelRef({
			ref,
			...(ownModelChoiceGone(ref, ref, findCatalogEntry(ref, catalog))
				? { gone: true as const }
				: {}),
		})
	);
}

/** The model the runtime runs for the per-tedi choice; null without one. */
export function chatModelRefFromRuntimeOverrides(
	runtimeOverrides: Record<string, unknown> | null | undefined,
	catalog: readonly ModelCatalogEntry[] = [],
): string | null {
	const choice = tediModelChoice(runtimeOverrides, catalog);
	return choice && runtimeModelRef(choice);
}

/**
 * The Stored `runtimeOverrides.agents.defaults.model.primary` string, before catalog validation. The projection reports this so an
 * operator whose pin was silently discarded (e.g. a `google/gemini-*` ref the
 * catalog has never carried) can see the value that is actually stored, not
 * just the `null` it normalizes to.
 */
export function rawChatModelOverride(
	runtimeOverrides: Record<string, unknown> | null | undefined,
): string | null {
	const primary = (
		runtimeOverrides as {
			agents?: { defaults?: { model?: { primary?: unknown } } };
		} | null
	)?.agents?.defaults?.model?.primary;
	return typeof primary === "string" && primary.length > 0 ? primary : null;
}

/**
 * The model a tedi's own chat turns run on, as a selection another tedi's
 * single turn can borrow (a reply draft routed to its owner runs on the
 * Drafter's fast model). Same precedence as `tedis.getModelPolicy`: the
 * per-tedi pin, then the runtime profile's `chatModelRef` with its chat
 * generation settings. Null when neither names a model.
 */
export async function tediChatTurnModel(
	db: DbClient,
	tedi: Pick<Tedi, "runtimeOverrides" | "runtimeProfileId" | "organizationId">,
): Promise<TurnModelSelection | null> {
	const catalog = await getModelCatalogConfig(db, tedi.organizationId);
	const profile = tedi.runtimeProfileId
		? await getRuntimeProfileById(db, tedi.runtimeProfileId)
		: null;
	const policy = tediProfileModelPolicy(tedi, profile);
	const modelRef =
		chatModelRefFromRuntimeOverrides(tedi.runtimeOverrides, catalog.entries) ??
		(typeof policy?.chatModelRef === "string" && policy.chatModelRef
			? policy.chatModelRef
			: null);
	if (
		!modelRef ||
		!(
			findCatalogEntry(modelRef, catalog.entries) ||
			gatewayProviderOfRef(modelRef)
		)
	)
		return null;
	const parsed = TurnModelSelectionSchema.safeParse({
		modelRef,
		generation: policy?.generation?.chat,
	});
	return parsed.success ? parsed.data : null;
}
