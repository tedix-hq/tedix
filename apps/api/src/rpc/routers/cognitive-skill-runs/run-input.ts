import { resolveSkillWorkflowExecution } from "../../../services/skill-workflow-execution";
import { skillGatewayIssue } from "../../../services/skill-owner-tedi-check";
import { skillGatewayNamespaces } from "../../../services/skill-tedi-move";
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

	const execution = resolveSkillWorkflowExecution(skill);
	if (execution.capabilityManifest.schedule?.followInstructions) {
		if (
			!["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Turn the skill on before running its instructions.",
			);
		if (
			skill.tediId !== input.tediId ||
			(context.tediId && context.tediId !== input.tediId)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Run this skill with its assigned tedi.",
			);
	}
	if (!execution.workflowSource) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"SKILL_NOT_EXECUTABLE: skill has no files['scripts/workflow.ts']",
		);
	}

	const gatewayIssue = await skillGatewayIssue(context.db, {
		organizationId: orgId,
		tediId: input.tediId,
		namespaces: skillGatewayNamespaces(execution.capabilityManifest),
	});
	if (gatewayIssue) throw createError(ErrorCodes.BAD_REQUEST, gatewayIssue);

	return { skill, ...execution, workflowSource: execution.workflowSource };
}
