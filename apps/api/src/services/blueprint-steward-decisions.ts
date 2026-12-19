import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { OsBlueprintPreflight } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { DbClient } from "@tedix/db/client";
import { getPolicyPackBySlugForOrganization } from "@tedix/db/queries/control-plane/definitions";
import {
	getTediByIdForOrganization,
	getTediBySlug,
} from "@tedix/db/queries/tedi-reads";
import type { Decision } from "./os-blueprint-preflight";

export async function resolvePolicyDecisions(input: {
	db: DbClient;
	organizationId: string;
	requirements: OsBlueprintRequirements;
}): Promise<Decision[]> {
	const decisions: Decision[] = [];
	for (const requirement of input.requirements.policies) {
		const subject = `${requirement.scope}:${requirement.slug}`;
		const declaredPin = {
			id: null,
			revision: requirement.version,
			digest: null,
		};
		const pack = await getPolicyPackBySlugForOrganization(
			input.db,
			input.organizationId,
			{
				scope: requirement.scope,
				slug: requirement.slug,
				version: requirement.version,
			},
		);
		if (!pack) {
			decisions.push({
				kind: "policy_pack",
				subject,
				verdict: "missing",
				reason: `no ${requirement.scope}-scoped policy pack ${requirement.slug} is resolvable for this organization`,
				declaredPin,
				resolvedPin: null,
			});
			continue;
		}
		const resolvedPin = { id: pack.id, revision: pack.version, digest: null };
		if (pack.status !== "active") {
			decisions.push({
				kind: "policy_pack",
				subject,
				verdict: "denied",
				reason: `policy pack ${requirement.slug} is ${pack.status}`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		if (pack.version !== requirement.version) {
			decisions.push({
				kind: "policy_pack",
				subject,
				verdict: "incompatible",
				reason: `policy pack ${requirement.slug} is pinned at version ${requirement.version} but this organization resolves version ${pack.version}`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		decisions.push({
			kind: "policy_pack",
			subject,
			verdict: "allowed",
			reason: `active policy pack ${requirement.slug} resolved at the pinned version ${requirement.version}`,
			declaredPin,
			resolvedPin,
		});
	}
	return decisions;
}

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
	if (isOtherMembersPersonalTedi(tedi, callerUserId))
		return {
			tedi: found,
			problem: {
				verdict: "denied",
				reason: `chosen steward tedi ${tedi.slug} is another member's personal tedi; choose an organization tedi or one of your own`,
			},
		};
	return { tedi: found, problem: null };
}

/** True for a personal tedi the caller does not own, which may not steward a workspace. */
export function isOtherMembersPersonalTedi(
	tedi: { scope: string | null; ownerUserId: string | null },
	callerUserId: string | null,
): boolean {
	return tedi.scope !== "organization" && tedi.ownerUserId !== callerUserId;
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
	if (isOtherMembersPersonalTedi(tedi, input.callerUserId)) {
		return {
			decision: {
				kind: "assignment",
				subject,
				verdict: "denied",
				reason: `steward tedi ${tedi.slug} is another member's personal tedi; choose an organization tedi or one of your own with stewardTediId`,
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
