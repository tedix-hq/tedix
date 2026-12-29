import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { externalSessionHoldsCurrentWorkAttempt } from "@tedix/db/queries/work-items/attempt-liveness";
import type { BaseContext } from "../rpc/orpc";

type Approval = Pick<
	TediApprovalRequest,
	"orgId" | "tediId" | "actionType" | "payload"
>;
export type ApprovalRequester = {
	type: "user" | "external_agent" | "tedi";
	id: string;
};

/** Requests whose tedi only routes the card to a list; it did not ask. */
const ROUTED_ACTIONS = new Set([
	"mcp.tool_call",
	"mcp.tool_catalog_change",
	"connection.personal_read",
	"payment_budget_override",
]);

/**
 * The caller, when it is the one that asked for this approval. A person who
 * may decide a request is not its requester: they decline it instead. An agent
 * session is only ever itself, never the person it works for.
 */
export async function approvalRequester(
	context: BaseContext,
	approval: Approval,
): Promise<ApprovalRequester | null> {
	if (!context.organizationId || context.organizationId !== approval.orgId)
		return null;
	const { payload } = approval;
	const principalId = context.externalAgentPrincipalId;
	if (principalId)
		return (await askedByAgent(context, approval, principalId))
			? { type: "external_agent", id: principalId }
			: null;
	const userId = context.authType === "user" ? context.user?.sub : undefined;
	if (userId)
		return payload.initiatedByUserId === userId
			? { type: "user", id: userId }
			: null;
	const tediId = context.tediId;
	return tediId && tediId === requestingTediId(approval)
		? { type: "tedi", id: tediId }
		: null;
}

/** The session that asked, or a later one that carries on the same task. */
async function askedByAgent(
	context: BaseContext,
	{ orgId, payload }: Approval,
	principalId: string,
): Promise<boolean> {
	const agent = payload.requestingAgent;
	if (!isRecord(agent))
		return payload.initiatedByAgentPrincipalId === principalId;
	const sessionId = context.externalAgentSessionId;
	if (agent.principalId !== principalId || !sessionId) return false;
	if (agent.sessionId === sessionId) return true;
	return (
		typeof payload.workItemId === "string" &&
		externalSessionHoldsCurrentWorkAttempt(context.db, {
			orgId,
			workItemId: payload.workItemId,
			principalId,
			sessionId,
		})
	);
}

function requestingTediId(approval: Approval): JsonValue | undefined {
	const { payload } = approval;
	if (payload.initiatedByTediId) return payload.initiatedByTediId;
	const reader = payload.workspaceReadActor;
	if (isRecord(reader)) return reader.tediId as JsonValue | undefined;
	return ROUTED_ACTIONS.has(approval.actionType) ||
		payload.kind === "home_tool_write"
		? undefined
		: approval.tediId;
}
