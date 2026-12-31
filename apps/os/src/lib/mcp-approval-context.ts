import { asRecord } from "@tedix/api-contract/utils/is-record";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export const MCP_TOOL_CALL = "mcp.tool_call";

export function payloadText(
	payload: Record<string, unknown> | null,
	key: string,
): string | null {
	const value = payload?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

export type McpApprovalContext = ReturnType<typeof mcpApprovalContext>;

function recordedDelegationRule(value: unknown) {
	const record = asRecord(value);
	if (typeof record?.eligible !== "boolean") return null;
	const readText = (key: string) =>
		sanitizeUntrustedText(payloadText(record, key) ?? "").trim();
	const rule = readText("rule");
	const source = readText("source");
	const reason = readText("reason");
	if (!rule || !source || !reason) return null;
	return { eligible: record.eligible, rule, source, reason };
}

export function mcpApprovalContext(
	payload: Record<string, unknown>,
	tediNames: Record<string, string>,
) {
	const target = asRecord(payload.target);
	const args = asRecord(payload.args);
	const agent = asRecord(payload.requestingAgent);
	const workspaceActor = asRecord(payload.workspaceReadActor);
	const principalId =
		payloadText(agent, "principalId") ??
		payloadText(payload, "externalAgentPrincipalId");
	const tediId =
		payloadText(payload, "initiatedByTediId") ??
		(workspaceActor?.kind === "tedi"
			? payloadText(workspaceActor, "tediId")
			: null);
	const userId = payloadText(payload, "initiatedByUserId");
	const machineId =
		payload.kind === "mcp_machine_tool_call"
			? payloadText(payload, "principalId")
			: null;
	const requester = principalId
		? `External agent ${principalId}`
		: machineId
			? `Machine ${machineId}`
			: tediId
				? (tediNames[tediId] ?? `Tedi ${tediId}`)
				: workspaceActor?.kind === "schedule"
					? "Scheduled workspace read"
					: userId
						? `Account ${userId} (no agent recorded)`
						: "Requester not recorded";
	const endpoint = payloadText(target, "endpoint");
	const toolId = payloadText(payload, "toolId");
	const workToolId = toolId?.startsWith("work.")
		? toolId.slice("work.".length)
		: payload.appSlug === "work"
			? toolId
			: null;
	const deletingComment =
		endpoint === "workItems/deleteComment" || workToolId === "delete_comment";
	const workComment =
		deletingComment ||
		endpoint === "workItems/editComment" ||
		workToolId === "edit_comment";
	const workItemId = payloadText(payload, "workItemId");
	const targetWorkId =
		payloadText(args, "workItemId") ??
		(workComment ? payloadText(args, "id") : null);
	const commentId = payloadText(args, "commentId");
	const operation = payloadText(target, "mcpToolName") ?? endpoint ?? toolId;
	const delegationRule = recordedDelegationRule(payload.delegationRule);
	const reason =
		delegationRule?.reason ??
		payloadText(payload, "approvalReason") ??
		(deletingComment
			? "Tedix paused this comment deletion for review."
			: target?.requiredRole === "owner"
				? "Only an owner can run this tool."
				: target?.requiredRole === "admin_or_owner"
					? "Only an owner or admin can run this tool."
					: target?.transport === "mcp" || target?.transport === "external"
						? "It acts in an app outside Tedix."
						: "This request is waiting for your decision.");
	return {
		requester,
		tediId,
		workItemId,
		targetWorkId,
		commentId,
		operation,
		reason,
		delegationRule,
	};
}
