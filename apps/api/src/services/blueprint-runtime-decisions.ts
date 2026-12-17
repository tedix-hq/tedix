import {
	findCatalogEntry,
	type ModelCatalogEntry,
	parseModelRef,
} from "@tedix/api-contract/schemas/model-catalog";
import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { DbClient } from "@tedix/db/client";
import {
	getRuntimeProfileById,
	getSystemDefaultRuntimeProfile,
} from "@tedix/db/queries/control-plane/definitions";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { ModelPolicy } from "@tedix/db/schema/control-plane";
import type { Decision } from "./os-blueprint-preflight";

const TIER_RANK: Record<ModelCatalogEntry["tier"], number> = {
	economy: 0,
	balanced: 1,
	frontier: 2,
};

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
