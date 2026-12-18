import { listRunTimelineArtifacts } from "@tedix/db/queries/artifact-reads";
import { buildSkillWorkflowTimeline } from "../../../services/skill-workflow-timeline";
import { createError, ErrorCodes } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import { getSkillRunForEnvironment, requireWorkflowRunTedi } from "./shared";

export const skillsGetWorkflowRunTimeline = authedSkills.getWorkflowRunTimeline
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRunForEnvironment(context, input.runId, orgId);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);
		if (
			run.workflowRetiredAt ||
			run.error === "REVOKED" ||
			run.error?.startsWith("REVOKED:")
		) {
			throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		}
		const artifacts = await listRunTimelineArtifacts(
			context.db,
			{ organizationId: orgId },
			run.id,
			run.executionEpoch ?? 0,
		);
		return buildSkillWorkflowTimeline(run, artifacts);
	});
