import type { OsBlueprintRequirements } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { DbClient } from "@tedix/db/client";
import { getSkillEntryBySlug } from "@tedix/db/queries/cognitive/skill-lookups";
// The same digest projection the skill-run and blueprint-export paths use.
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { canonicalDigest } from "../lib/blueprint-digest";
import type { Decision } from "./os-blueprint-preflight";

export async function resolveSkillDecisions(input: {
	db: DbClient;
	organizationId: string;
	requirements: OsBlueprintRequirements;
}): Promise<Decision[]> {
	const decisions: Decision[] = [];
	for (const requirement of input.requirements.skills) {
		const subject = `${requirement.role}:${requirement.slug}`;
		const declaredPin = {
			id: requirement.skillId,
			revision: requirement.revision,
			digest: requirement.workflowSha256,
		};
		// Org-scoped by construction: `getSkillEntryBySlug` takes organizationId
		// positionally, so a slug pinned by another tenant's blueprint can only
		// ever resolve against rows this organization owns.
		const skill = await getSkillEntryBySlug(
			input.db,
			input.organizationId,
			requirement.slug,
		);
		if (!skill) {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "missing",
				reason: `no skill with slug ${requirement.slug} exists in this organization`,
				declaredPin,
				resolvedPin: null,
			});
			continue;
		}
		const resolvedPin = {
			id: skill.id,
			revision: skill.revision ?? null,
			digest: null as string | null,
		};
		if (skill.id !== requirement.skillId) {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "denied",
				reason: `slug ${requirement.slug} is owned by a different skill (${skill.id}) in this organization; the pinned skill ${requirement.skillId} is not reachable here`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		if (skill.lifecycleState === "archived") {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "denied",
				reason: `skill ${requirement.slug} is archived`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		if ((skill.revision ?? null) !== requirement.revision) {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "incompatible",
				reason: `skill ${requirement.slug} is pinned at revision ${requirement.revision} but has moved to ${skill.revision ?? "unversioned"}; skill revisions version in place, so the pinned bytes cannot be restored — re-pin the blueprint`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		if (requirement.workflowSha256) {
			const files = (skill.files ?? null) as Record<string, string> | null;
			const workflowSource = files?.["scripts/workflow.ts"];
			if (!workflowSource) {
				decisions.push({
					kind: "skill",
					subject,
					verdict: "incompatible",
					reason: `skill ${requirement.slug} pins a workflow digest but carries no files['scripts/workflow.ts']`,
					declaredPin,
					resolvedPin,
				});
				continue;
			}
			const digest = await sha256Hex(workflowSource);
			if (digest !== requirement.workflowSha256) {
				decisions.push({
					kind: "skill",
					subject,
					verdict: "incompatible",
					reason: `skill ${requirement.slug} is at revision ${requirement.revision} as pinned, but its workflow content digest has changed`,
					declaredPin,
					resolvedPin: { ...resolvedPin, digest },
				});
				continue;
			}
			decisions.push({
				kind: "skill",
				subject,
				verdict: "allowed",
				reason: `skill ${requirement.slug} resolved at the pinned revision ${requirement.revision} with a matching workflow digest`,
				declaredPin,
				resolvedPin: { ...resolvedPin, digest },
			});
			continue;
		}
		decisions.push({
			kind: "skill",
			subject,
			verdict: "allowed",
			reason: `skill ${requirement.slug} resolved at the pinned revision ${requirement.revision}`,
			declaredPin,
			resolvedPin,
		});
	}
	return decisions;
}

/**
 * The identity a carried skill is matched by: its SKILL.md and files. A
 * same-slug skill is reused only when this digest matches, so a blueprint
 * never binds to, or overwrites, a different skill that happens to share it.
 */
export function skillSourceDigest(
	content: string | null,
	files: Record<string, string> | null,
): Promise<string> {
	return canonicalDigest({ content: content ?? "", files: files ?? {} });
}

export async function resolveSkillAssetDecisions(input: {
	db: DbClient;
	organizationId: string;
	definition: OsBlueprintDefinition;
}): Promise<Decision[]> {
	const decisions: Decision[] = [];
	for (const asset of input.definition.skills ?? []) {
		const subject = `${asset.role}:${asset.slug}`;
		const digest = await skillSourceDigest(asset.content, asset.files);
		const declaredPin = { id: null, revision: null, digest };
		const skill = await getSkillEntryBySlug(
			input.db,
			input.organizationId,
			asset.slug,
		);
		if (!skill) {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "allowed",
				reason: `skill ${asset.slug} is not in this organization yet; instantiation records the blueprint's copy as a draft for an owner or admin to certify`,
				declaredPin,
				resolvedPin: null,
			});
			continue;
		}
		const resolvedPin = {
			id: skill.id,
			revision: skill.revision ?? null,
			digest: await skillSourceDigest(
				skill.content,
				(skill.files ?? null) as Record<string, string> | null,
			),
		};
		if (skill.lifecycleState === "archived") {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "denied",
				reason: `skill ${asset.slug} is archived in this organization; restore it or free the slug`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		if (resolvedPin.digest !== digest) {
			decisions.push({
				kind: "skill",
				subject,
				verdict: "incompatible",
				reason: `slug ${asset.slug} is already used by a skill whose SKILL.md or files differ from the blueprint's copy; rename that skill or make it match before instantiating`,
				declaredPin,
				resolvedPin,
			});
			continue;
		}
		decisions.push({
			kind: "skill",
			subject,
			verdict: "allowed",
			reason: `skill ${asset.slug} is already installed here with the blueprint's exact SKILL.md and files (${skill.lifecycleState})`,
			declaredPin,
			resolvedPin,
		});
	}
	return decisions;
}
