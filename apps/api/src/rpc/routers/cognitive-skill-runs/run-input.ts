import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { assertExpectedSkillRevision, requireOwnedTedi } from "./shared";

export async function resolveSkillWorkflowInput(
	context: BaseContext,
	orgId: string,
	input: {
		certification?: boolean;
		tediId: string;
		workItemId?: string;
		skillId?: string;
		slug?: string;
		expectedSkillRevision?: number;
	},
) {
	if (
		input.certification &&
		(context.authType !== "user" ||
			!context.user?.sub ||
			context.tediId ||
			context.externalAgentPrincipalId ||
			!["owner", "admin"].includes(context.userRole ?? ""))
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Certification runs require a signed-in organization owner or admin",
		);
	}
	await requireOwnedTedi(context, input.tediId, orgId);
	if (input.workItemId) {
		const workItem = await getWorkItemById(context.db, input.workItemId);
		if (!workItem || workItem.orgId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
		}
	}

	if (!input.skillId && !input.slug) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Either skillId or slug is required",
		);
	}

	const skill = input.skillId
		? await getSkillEntry(context.db, input.skillId, orgId)
		: await getSkillEntryBySlug(context.db, orgId, input.slug!);
	if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	assertExpectedSkillRevision(input.expectedSkillRevision, skill.revision);
	if (skill.lifecycleState === "draft" && !input.certification) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Skill is draft; a signed-in organization owner or admin must certify and activate it before unattended runs, including read-only workflows. To test the reviewed revision, that person must use certification=true. Work admission and params.probe do not grant certification authority.",
		);
	}

	const files = (skill.files ?? null) as Record<string, string> | null;
	const workflowSource = files?.["scripts/workflow.ts"];
	if (!workflowSource) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"SKILL_NOT_EXECUTABLE: skill has no files['scripts/workflow.ts']",
		);
	}

	// The manifest is in SKILL.md frontmatter. New revisions store SKILL.md
	// in skill.content; preserve the fallback order for older records.
	const skillDoc =
		files?.["SKILL.md"] ?? (skill.content as string | null) ?? "";
	const capabilityManifest = parseCapabilityManifest(skillDoc);
	return { skill, workflowSource, skillDoc, capabilityManifest };
}
