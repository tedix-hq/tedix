/**
 * Steward and runtime resolution for blueprint preflight: the chosen-steward
 * check, the steward and runtime decisions, and runtime profile evaluation.
 * Only the `Decision` type comes from the preflight module.
 */

import {
	findCatalogEntry,
	type ModelCatalogEntry,
	parseModelRef,
} from "@tedix/api-contract/schemas/model-catalog";
import type {
	OsBlueprintPreflight,
	OsBlueprintRequirements,
} from "@tedix/api-contract/schemas/os-blueprints";
import type { DbClient } from "@tedix/db/client";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import {
	getRuntimeProfileById,
	getSystemDefaultRuntimeProfile,
} from "@tedix/db/queries/control-plane/definitions";
import {
	getTediById,
	getTediByIdForOrganization,
	getTediBySlug,
} from "@tedix/db/queries/tedis";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import type { Decision } from "./os-blueprint-preflight";

const TIER_RANK: Record<ModelCatalogEntry["tier"], number> = {
	economy: 0,
	balanced: 1,
	frontier: 2,
};

/**
 * Reads a tedi the installer chose as steward and reports any problem with
 * it. It must be an active tedi of the installing organization, and either an
 * organization tedi or the caller's own personal tedi, so nobody makes another
 * member's personal tedi run a workspace: the same rule as a workspace's
 * default tedi.
 */
export async function resolveChosenSteward(
	db: DbClient,
	organizationId: string,
	tediId: string,
	callerUserId: string | null,
): Promise<{
	tedi: { id: string; slug: string } | null;
	problem: { verdict: "missing" | "denied"; reason: string } | null;
}> {
	const tedi = await getTediByIdForOrganization(db, tediId, organizationId);
	if (!tedi)
		return {
			tedi: null,
			problem: {
				verdict: "missing",
				reason: "the chosen steward tedi does not exist in this organization",
			},
		};
	const found = { id: tedi.id, slug: tedi.slug };
	if (tedi.status !== "active")
		return {
			tedi: found,
			problem: {
				verdict: "denied",
				reason: `chosen steward tedi ${tedi.slug} is ${tedi.status ?? "not active"}`,
			},
		};
	if (tedi.scope !== "organization" && tedi.ownerUserId !== callerUserId)
		return {
			tedi: found,
			problem: {
				verdict: "denied",
				reason: `chosen steward tedi ${tedi.slug} is another member's personal tedi; choose an organization tedi or one of your own`,
			},
		};
	return { tedi: found, problem: null };
}

/**
 * The declared steward must be a live tedi in the caller's organization. A
 * missing steward with a template is created by instantiation. Without one it
 * is a configuration gap, not a definitional one: another organization
 * satisfies it by creating or renaming its own tedi, or by choosing one.
 *
 * A tedi the installer chose replaces the slug lookup. Its decision records
 * the choice as `declaredPin`, which a later upgrade reuses so the workspace
 * keeps the steward it was bound to.
 */
export async function resolveStewardDecision(input: {
	db: DbClient;
	organizationId: string;
	requirements: OsBlueprintRequirements;
	stewardTediId: string | null;
	callerUserId: string | null;
}): Promise<{
	decision: Decision;
	tediId: string | null;
	willCreate: boolean;
} | null> {
	const steward = input.requirements.steward;
	if (input.stewardTediId) {
		const chosen = await resolveChosenSteward(
			input.db,
			input.organizationId,
			input.stewardTediId,
			input.callerUserId,
		);
		const subject = `steward:${steward?.tediSlug ?? chosen.tedi?.slug ?? input.stewardTediId}`;
		const declaredPin = {
			id: input.stewardTediId,
			revision: null,
			digest: null,
		};
		const resolvedPin = chosen.tedi
			? { id: chosen.tedi.id, revision: null, digest: null }
			: null;
		return {
			decision: {
				kind: "assignment",
				subject,
				verdict: chosen.problem?.verdict ?? "allowed",
				reason:
					chosen.problem?.reason ??
					`chosen tedi ${chosen.tedi!.slug} is active in this organization and stewards the blueprint`,
				declaredPin,
				resolvedPin,
			},
			tediId: chosen.tedi?.id ?? null,
			willCreate: false,
		};
	}
	if (!steward) return null;
	const subject = `steward:${steward.tediSlug}`;
	const tedi = await getTediBySlug(
		input.db,
		input.organizationId,
		steward.tediSlug,
	);
	if (!tedi && steward.template) {
		return {
			decision: {
				kind: "assignment",
				subject,
				verdict: "allowed",
				reason: `no tedi ${steward.tediSlug} exists in this organization yet; instantiation creates it from the blueprint's steward template`,
			},
			tediId: null,
			willCreate: true,
		};
	}
	if (!tedi) {
		return {
			decision: {
				kind: "assignment",
				subject,
				verdict: "missing",
				reason: `no tedi ${steward.tediSlug} exists in this organization to steward the blueprint; choose one with stewardTediId`,
			},
			tediId: null,
			willCreate: false,
		};
	}
	const pin = { id: tedi.id, revision: null, digest: null };
	if (tedi.status !== "active") {
		return {
			decision: {
				kind: "assignment",
				subject,
				verdict: "denied",
				reason: `steward tedi ${tedi.slug} is ${tedi.status ?? "not active"}`,
				resolvedPin: pin,
			},
			tediId: tedi.id,
			willCreate: false,
		};
	}
	return {
		decision: {
			kind: "assignment",
			subject,
			verdict: "allowed",
			reason: `tedi ${tedi.slug} is active in this organization and stewards the blueprint`,
			resolvedPin: pin,
		},
		tediId: tedi.id,
		willCreate: false,
	};
}

/** The tedi a recorded preflight's steward decision was bound to by choice, if any. */
export function chosenStewardTediId(
	preflight: OsBlueprintPreflight | null,
): string | null {
	const decision = preflight?.decisions.find(
		(entry) =>
			entry.kind === "assignment" && entry.subject.startsWith("steward:"),
	);
	return decision?.declaredPin?.id ?? null;
}

export async function resolveRuntimeDecision(input: {
	db: DbClient;
	organizationId: string;
	requirements: OsBlueprintRequirements;
	tediId: string | null;
	/** True when instantiation will create the steward, which gets the system default profile. */
	stewardWillBeCreated: boolean;
}): Promise<Decision | null> {
	const runtime = input.requirements.runtime;
	if (!runtime) return null;
	const declaredPin = {
		id: runtime.modelRef,
		revision: null,
		digest: null,
	};
	const subject = runtime.modelRef ?? runtime.minTier ?? "runtime";
	if (!input.tediId && input.stewardWillBeCreated) {
		const profile = await getSystemDefaultRuntimeProfile(input.db);
		if (!profile) {
			return {
				kind: "model",
				subject,
				verdict: "missing",
				reason:
					"the steward instantiation creates gets the system default runtime profile, and none is published",
				declaredPin,
				resolvedPin: null,
			};
		}
		return evaluateRuntimeProfile({
			db: input.db,
			runtime,
			profile,
			subject,
			declaredPin,
		});
	}
	if (!input.tediId) {
		return {
			kind: "model",
			subject,
			verdict: "missing",
			reason:
				"model/runtime compatibility resolves against a target tedi's runtime profile; none was supplied, so nothing could be read",
			declaredPin,
			resolvedPin: null,
		};
	}
	const tedi = await getTediById(input.db, input.tediId);
	if (!tedi || tedi.organizationId !== input.organizationId) {
		return {
			kind: "model",
			subject,
			verdict: "denied",
			reason: "the selected tedi does not exist in this organization",
			declaredPin,
			resolvedPin: null,
		};
	}
	const profile = tedi.runtimeProfileId
		? await getRuntimeProfileById(input.db, tedi.runtimeProfileId)
		: null;
	if (!profile) {
		return {
			kind: "model",
			subject,
			verdict: "missing",
			reason: `tedi ${tedi.slug} has no resolvable runtime profile`,
			declaredPin,
			resolvedPin: null,
		};
	}
	return evaluateRuntimeProfile({
		db: input.db,
		runtime,
		profile,
		subject,
		declaredPin,
	});
}

async function evaluateRuntimeProfile(input: {
	db: DbClient;
	runtime: NonNullable<OsBlueprintRequirements["runtime"]>;
	profile: NonNullable<Awaited<ReturnType<typeof getRuntimeProfileById>>>;
	subject: string;
	declaredPin: Decision["declaredPin"];
}): Promise<Decision> {
	const { runtime, profile, subject, declaredPin } = input;
	if (profile.status !== "active") {
		return {
			kind: "model",
			subject,
			verdict: "denied",
			reason: `runtime profile ${profile.slug} is ${profile.status}`,
			declaredPin,
			resolvedPin: { id: profile.id, revision: profile.version, digest: null },
		};
	}
	const modelPolicy = profile.config?.modelPolicy as ModelPolicy | undefined;
	const chatModelRef =
		typeof modelPolicy?.chatModelRef === "string"
			? modelPolicy.chatModelRef
			: null;
	const resolvedPin = {
		id: chatModelRef,
		revision: profile.version,
		digest: null,
	};
	if (!chatModelRef) {
		return {
			kind: "model",
			subject,
			verdict: "missing",
			reason: `runtime profile ${profile.slug} declares no chat model ref, so compatibility cannot be established`,
			declaredPin,
			resolvedPin,
		};
	}
	if (runtime.modelRef && runtime.modelRef !== chatModelRef) {
		return {
			kind: "model",
			subject,
			verdict: "incompatible",
			reason: `the blueprint pins ${runtime.modelRef} but runtime profile ${profile.slug} serves ${chatModelRef}`,
			declaredPin,
			resolvedPin,
		};
	}
	const entry = parseModelRef(chatModelRef)
		? findCatalogEntry(
				chatModelRef,
				(await getPublishedModelCatalog(input.db)).entries,
			)
		: undefined;
	if (!entry) {
		// Unknown stays unknown: an off-catalog ref is not evidence of either
		// compatibility or incompatibility, so it resolves `missing`, not
		// `incompatible`.
		return {
			kind: "model",
			subject,
			verdict: "missing",
			reason: `runtime profile ${profile.slug} serves ${chatModelRef}, which is not in the cognition catalog, so tier and reasoning cannot be resolved`,
			declaredPin,
			resolvedPin,
		};
	}
	if (runtime.minTier && TIER_RANK[entry.tier] < TIER_RANK[runtime.minTier]) {
		return {
			kind: "model",
			subject,
			verdict: "incompatible",
			reason: `the blueprint needs at least the ${runtime.minTier} tier but ${entry.ref} is ${entry.tier}`,
			declaredPin,
			resolvedPin,
		};
	}
	if (runtime.requiresReasoning && !entry.reasoning) {
		return {
			kind: "model",
			subject,
			verdict: "incompatible",
			reason: `the blueprint requires a reasoning model but ${entry.ref} is not one`,
			declaredPin,
			resolvedPin,
		};
	}
	return {
		kind: "model",
		subject,
		verdict: "allowed",
		reason: `runtime profile ${profile.slug} serves ${entry.ref} (${entry.tier}${entry.reasoning ? ", reasoning" : ""}), which satisfies the declaration`,
		declaredPin,
		resolvedPin,
	};
}
