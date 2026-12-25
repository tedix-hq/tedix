import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getPersonalRequestConsent } from "@tedix/db/queries/personal-request-consent";
import type { ListWorkActivityInput } from "@tedix/api-contract/schemas/work-activity";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import type { BaseContext } from "../../context";
import { getRequestOrganizationMembership } from "../../org-membership";
import { createError, ErrorCodes } from "../../orpc";
import { matchesPersistedHomeDelegation } from "../mcp-credential-delegation";

export async function workActivityVisibility(
	context: BaseContext,
	orgId: string,
	input: ListWorkActivityInput,
) {
	const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
	if (context.authType === "user" && context.userId)
		return { viewerUserId: context.userId, excludeProjectId };

	const deny = () =>
		createError(
			ErrorCodes.FORBIDDEN,
			"Work Insights cannot establish the viewer's report access for this request.",
		);
	if (context.authType === "user") throw deny();
	const homeRunId = context.headers.get("X-Tedix-Home-Run-Id");
	const { tediId } = context;
	if (!tediId) return { excludeProjectId };
	if (!homeRunId) {
		if (
			input.insights ||
			(context.headers.has("X-Tedix-Kernel-Run-Id") &&
				!context.headers.has("X-Tedix-Skill-Run-Id"))
		)
			throw deny();
		return { excludeProjectId };
	}

	const runId = context.headers.get("X-Tedix-Request-Run-Id");
	const workItemId = context.headers.get("X-Tedix-Request-Work-Item-Id");
	if (
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.authType !== "service-binding" ||
		!runId ||
		!workItemId
	)
		throw deny();

	const [home, admission] = await Promise.all([
		getKernelRuntimeRun(context.db, { id: homeRunId, organizationId: orgId }),
		getPersonalRequestConsent(context.db, orgId, homeRunId),
	]);
	const subject = admission?.actorId;
	const grant = admission?.metadata;
	if (
		!home ||
		!matchesPersistedHomeDelegation(home, { tediId, runId, workItemId }) ||
		!subject ||
		grant?.requesterUserId !== subject ||
		grant.rootRunId !== homeRunId ||
		grant.conversationId !== home.conversationId ||
		grant.tediId !== null ||
		typeof grant.expiresAt !== "string" ||
		!(Date.parse(grant.expiresAt) > Date.now())
	)
		throw deny();

	const member = await getRequestOrganizationMembership(
		context,
		orgId,
		subject,
	);
	if (member?.status !== "active" || !member.userId) throw deny();
	const viewerExcludedProjectId = await excludedAgentReviewProjectId(
		context,
		orgId,
		member.role,
	);
	if (viewerExcludedProjectId && viewerExcludedProjectId === input.projectId)
		throw deny();
	// An answering tedi must also be able to read the same scope itself.
	if (
		excludeProjectId &&
		!viewerExcludedProjectId &&
		(!input.projectId || input.projectId === excludeProjectId)
	)
		throw deny();
	return {
		viewerUserId: member.userId,
		excludeProjectId: viewerExcludedProjectId ?? excludeProjectId,
	};
}
