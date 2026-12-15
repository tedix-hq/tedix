import type { Project } from "@tedix/db/schema/projects";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { WorkItem } from "@tedix/db/schema/work-items";

/**
 * Why a tedi may not grant one more run on this Work under its
 * `workAttemptGrant` tool policy, or undefined when it may. The policy covers
 * accepted coding Work of low or medium risk that needs no special authority
 * (money, identity, deletion and the like are named as required authorities),
 * in a project the tedi leads or Work it stewards.
 */
export function tediAttemptGrantRefusal(
	tedi: Pick<Tedi, "id" | "toolPolicy">,
	item: Pick<
		WorkItem,
		| "disposition"
		| "workKind"
		| "riskLevel"
		| "requiredAuthorities"
		| "metadata"
		| "stewardType"
		| "stewardId"
	>,
	project: Pick<Project, "status" | "leadTediId"> | null | undefined,
): string | undefined {
	if (tedi.toolPolicy?.workAttemptGrant !== "low-medium-coding")
		return "This tedi's tool policy does not allow it to grant a run";
	if (tedi.toolPolicy.delegatedWork !== "write")
		return "This tedi's tool policy does not allow Work decisions";
	if (
		item.disposition !== "accepted" ||
		item.workKind !== "coding" ||
		!["low", "medium"].includes(item.riskLevel) ||
		item.requiredAuthorities.length > 0 ||
		item.metadata?.destructive === true
	)
		return "A tedi can grant a run only on accepted low or medium risk coding Work that needs no special authority";
	const leadsProject =
		project?.status === "active" && project.leadTediId === tedi.id;
	const stewardsWork =
		item.stewardType === "tedi" && item.stewardId === tedi.id;
	if (!leadsProject && !stewardsWork)
		return "A tedi can grant a run only in a project it leads or on Work it stewards";
}
