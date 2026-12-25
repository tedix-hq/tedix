import {
	skillRevisionEvidenceUri,
	type WorkAttemptSettlement,
} from "@tedix/api-contract/schemas/work-attempts";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { factoryTimestampMs } from "@tedix/db/queries/factories/verdict";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../rpc/orpc";

/**
 * The person accountable for the Work must be an active owner or admin of the
 * organization whose skill proves it, and still belong to the Work's own.
 */
async function workOwnerManages(
	context: BaseContext,
	work: WorkItem,
	organizationId: string,
): Promise<boolean> {
	if (work.accountableOwnerType !== "user" || !work.accountableOwnerId)
		return false;
	const [here, there] = await Promise.all(
		[work.orgId, organizationId].map((orgId) =>
			getMemberByCanonicalUserId(context.db, orgId, work.accountableOwnerId!),
		),
	);
	return (
		here?.status === "active" &&
		there?.status === "active" &&
		there.kind === "human" &&
		["owner", "admin"].includes(there.role)
	);
}

/**
 * Why a skill revision does not prove this Attempt's result, or undefined when
 * it does. The run and the live skill are read here, never taken from the
 * caller.
 */
export async function skillRevisionProblem(
	context: BaseContext,
	work: WorkItem,
	attemptId: string,
	proof: Extract<WorkAttemptSettlement, { mode: "skill_revision" }>,
): Promise<string | undefined> {
	const { metadata } = work;
	const pinned = metadata?.artifactKind === "skill_revision";
	if (metadata?.artifactKind && !pinned)
		return "The settlement artifact type does not match the accepted Work.";
	const evidence = await getWorkItemEvidence(context.db, {
		orgId: work.orgId,
		workItemId: work.id,
		evidenceId: proof.evidenceId,
	});
	if (
		evidence?.attemptId !== attemptId ||
		evidence.kind !== proof.mode ||
		evidence.uri !== proof.evidenceUri
	)
		return "Submit evidence for this artifact on the admitted Attempt before closing Work.";
	// The short form names only the run, so the Work must name the revision.
	const named =
		proof.evidenceUri === skillRevisionEvidenceUri(proof) ||
		(pinned && proof.evidenceUri === `skill://runs/${proof.skillRunId}`);
	if (
		!named ||
		(pinned &&
			(metadata.artifactSkillId !== proof.skillId ||
				metadata.artifactSkillRevision !== proof.skillRevision))
	)
		return "The skill run does not match the accepted skill revision.";

	const skill = await getSkillEntry(context.db, proof.skillId);
	// One answer for both cases, so a refusal never confirms a foreign skill.
	if (
		!skill ||
		(skill.organizationId !== work.orgId &&
			!(await workOwnerManages(context, work, skill.organizationId)))
	)
		return "The skill was not found in this organization or in one where the person accountable for this Work is an owner or admin.";
	if (
		skill.revision !== proof.skillRevision ||
		!["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "")
	)
		return `Skill revision ${proof.skillRevision} is not live. Activate it, run it, then settle again.`;
	const run = await getSkillRun(
		context.db,
		proof.skillRunId,
		skill.organizationId,
		context.env.ENVIRONMENT,
	);
	if (
		run?.status !== "completed" ||
		run.skillId !== proof.skillId ||
		run.skillRevision !== proof.skillRevision ||
		(run.workItemId && run.workItemId !== work.id)
	)
		return `A completed run on skill revision ${proof.skillRevision} is required.`;
	// Without a pinned revision the Attempt chose it, so it must be new work.
	if (
		!pinned &&
		!(factoryTimestampMs(run.startedAt) >= factoryTimestampMs(work.createdAt))
	)
		return `The run on skill revision ${proof.skillRevision} started before this Work existed.`;
}
