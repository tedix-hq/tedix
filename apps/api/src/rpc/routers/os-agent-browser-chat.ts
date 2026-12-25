import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	AGENT_BROWSER_CHAT_TOOLS,
	AgentBrowserChatGrantSchema,
	type AgentBrowserChatOperation,
	type AgentBrowserChatRuntime,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { requireOrgId } from "../org-scope";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { verifiedExternalAgent } from "./work-items-external-agent-session";

const authed = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT));

async function requireChatGrant(
	context: BaseContext,
	operation: keyof typeof AGENT_BROWSER_CHAT_TOOLS,
	requestedWorkspaceId?: string,
) {
	const organizationId = requireOrgId(context);
	if (
		context.serviceBindingAuthorization?.toolId.split("__").at(-1) !==
		AGENT_BROWSER_CHAT_TOOLS[operation].name
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The agent Chat gateway is required.",
		);

	const agent = await verifiedExternalAgent(context, organizationId);
	const org = await getOrganizationById(context.db, organizationId);
	const grant = AgentBrowserChatGrantSchema.safeParse(
		org?.metadata?.agentBrowserChat,
	);
	if (
		!agent ||
		agent.ownerBound ||
		!grant.success ||
		!grant.data.principalIds.includes(agent.executor.id) ||
		(requestedWorkspaceId && requestedWorkspaceId !== grant.data.workspaceId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"No test Chat workspace is granted.",
		);

	const scope = { organizationId, workspaceId: grant.data.workspaceId };
	const workspace = await getOsWorkspace(context.db, scope);
	if (workspace?.status !== "active" || workspace.visibility !== "org")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The test Chat workspace is unavailable.",
		);
	return {
		scope,
		workspaceName: workspace.name,
		sessionId: agent.executor.sessionId,
	};
}

async function runChatOperation(
	context: BaseContext,
	grant: Awaited<ReturnType<typeof requireChatGrant>>,
	operation: AgentBrowserChatOperation,
) {
	const { WORKSPACE_RUNTIME } = context.env as unknown as {
		WORKSPACE_RUNTIME?: AgentBrowserChatRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable.",
		);
	return WORKSPACE_RUNTIME.agentBrowserChat(
		grant.scope,
		grant.sessionId,
		operation,
	);
}

export const osAgentBrowserChatProcedures = {
	readAgentBrowserChat: authed.conversations.readAgentBrowserChat
		.use(AUTHZ.osRead)
		.handler(async ({ context, input }) => {
			const grant = await requireChatGrant(context, "read", input.workspaceId);
			const turn = input.turnId
				? await runChatOperation(context, grant, {
						type: "read",
						turnId: input.turnId,
					})
				: null;
			if (input.turnId && (!turn || typeof turn !== "object"))
				throw createError(ErrorCodes.NOT_FOUND, "Test chat not found.");
			return {
				workspaceId: grant.scope.workspaceId,
				workspaceName: grant.workspaceName,
				turn: typeof turn === "object" ? turn : null,
			};
		}),
	sendAgentBrowserMessage: authed.conversations.sendAgentBrowserMessage
		.use(AUTHZ.osRun)
		.handler(async ({ context, input }) => {
			const grant = await requireChatGrant(context, "send", input.workspaceId);
			const turn = await runChatOperation(context, grant, {
				type: "send",
				turnId: input.turnId,
				text: input.text,
				...(input.modelId ? { modelId: input.modelId } : {}),
				...(input.interruptionCheck ? { interruptionCheck: true } : {}),
			});
			if (!turn || typeof turn !== "object")
				throw createError(
					ErrorCodes.CONFLICT,
					"This test chat is no longer available.",
				);
			return turn;
		}),
	deleteAgentBrowserChat: authed.conversations.deleteAgentBrowserChat
		.use(AUTHZ.osRun)
		.handler(async ({ context, input }) => {
			const grant = await requireChatGrant(
				context,
				"delete",
				input.workspaceId,
			);
			const result = await runChatOperation(context, grant, {
				type: "delete",
				turnId: input.turnId,
			});
			if (result === "busy")
				throw createError(
					ErrorCodes.CONFLICT,
					"Wait for the reply before deleting.",
				);
			if (result !== "deleted")
				throw createError(ErrorCodes.NOT_FOUND, "Test chat not found.");
			return { deleted: true as const };
		}),
};
