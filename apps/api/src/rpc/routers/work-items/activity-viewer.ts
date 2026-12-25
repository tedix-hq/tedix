import {
	verifyWorkspaceViewerToken,
	WORKSPACE_VIEWER_HEADER,
} from "@tedix/auth/workspace-viewer-token";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getPersonalRequestConsent } from "@tedix/db/queries/personal-request-consent";
import type { ListWorkActivityInput } from "@tedix/api-contract/schemas/work-activity";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import type { BaseContext } from "../../context";
import { getRequestOrganizationMembership } from "../../org-membership";
import { createError, ErrorCodes } from "../../orpc";
import { matchesPersistedHomeDelegation } from "../mcp-credential-delegation";

type WorkActivityVisibility =
	| { viewerUserId?: string; excludeProjectId?: string }
	/** A verified viewer sees more than the answering tedi, so read nothing. */
	| { viewerReportOnly: true };

export async function workActivityVisibility(
	context: BaseContext,
	orgId: string,
	input: ListWorkActivityInput,
): Promise<WorkActivityVisibility> {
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
	const chatViewerToken = context.headers.get(WORKSPACE_VIEWER_HEADER);
	const { tediId } = context;
	if (!tediId) {
		if (context.headers.has(WORKSPACE_VIEWER_HEADER) || homeRunId) throw deny();
		return { excludeProjectId };
	}
	if (!homeRunId && !chatViewerToken) {
		if (
			input.insights ||
			(context.headers.has("X-Tedix-Kernel-Run-Id") &&
				!context.headers.has("X-Tedix-Skill-Run-Id"))
		)
			throw deny();
		return { excludeProjectId };
	}

	// One request answers one person, so two proofs at once are refused.
	if (
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.authType !== "service-binding" ||
		(homeRunId && chatViewerToken)
	)
		throw deny();
	const subject = chatViewerToken
		? await workspaceChatViewer(context, orgId, tediId, chatViewerToken)
		: homeRunId
			? await homeRunViewer(context, orgId, tediId, homeRunId)
			: undefined;
	if (!subject) throw deny();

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
	// An answering tedi must also be able to read the same scope itself. Totals
	// that leave out a project the viewer can see would not match their report,
	// so the viewer gets a link to it instead; a plain feed only drops that
	// project's events.
	if (excludeProjectId && !viewerExcludedProjectId) {
		if (input.projectId === excludeProjectId) throw deny();
		if (input.insights && !input.projectId) return { viewerReportOnly: true };
	}
	return {
		viewerUserId: member.userId,
		excludeProjectId: viewerExcludedProjectId ?? excludeProjectId,
	};
}

/** The person the tedi runtime signed as the sender of a workspace chat message. */
async function workspaceChatViewer(
	context: BaseContext,
	orgId: string,
	tediId: string,
	token: string,
): Promise<string | undefined> {
	try {
		const viewer = await verifyWorkspaceViewerToken(
			context.env.SECRETS_MASTER_KEY,
			token,
		);
		return viewer.organizationId === orgId && viewer.tediId === tediId
			? viewer.viewerSubject
			: undefined;
	} catch {
		return undefined;
	}
}

/** The person whose admitted Home request dispatched this tedi's run. */
async function homeRunViewer(
	context: BaseContext,
	orgId: string,
	tediId: string,
	homeRunId: string,
): Promise<string | undefined> {
	const runId = context.headers.get("X-Tedix-Request-Run-Id");
	const workItemId = context.headers.get("X-Tedix-Request-Work-Item-Id");
	if (!runId || !workItemId) return undefined;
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
		return undefined;
	return subject;
}
