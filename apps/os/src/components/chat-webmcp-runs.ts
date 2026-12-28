import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import {
	CHAT_DEEP_LINK,
	chatDeepLink,
	executeArgs,
	type ResolveChatWebMcpDeps,
} from "./chat-webmcp-deps";
import { toWebMcpFailure } from "./webmcp-execute";

export function buildRespondHomeApprovalTool(
	resolveDeps: ResolveChatWebMcpDeps,
): WebMcpToolDef {
	return {
		name: "respond_home_approval",
		annotations: { readOnlyHint: false, consequentialHint: true },
		description:
			"Approve or reject the action, delegation, workstation attachment, or plan that a Tedix Home run is waiting on. The server resolves the pending target from the run and applies the decision exactly once.",
		inputSchema: {
			type: "object",
			properties: {
				runId: {
					type: "string",
					description: "Parent Home run id shown by the approval card.",
				},
				decision: {
					type: "string",
					enum: ["approve", "reject"],
					description:
						"approve authorizes the pending Home action or plan; reject declines it.",
				},
				assignmentIds: {
					type: "array",
					items: { type: "string" },
					description:
						"Optional subset of assignment ids when responding to a proposed Home plan.",
				},
				note: {
					type: "string",
					description: "Optional operator note, up to 2000 characters.",
				},
			},
			required: ["runId", "decision"],
			additionalProperties: false,
		},
		execute: async (args, executeOptions) => {
			try {
				const runId = args["runId"];
				const decision = args["decision"];
				if (typeof runId !== "string" || runId.trim() === "") {
					return webMcpError(
						"runId is required and must be a non-empty string.",
					);
				}
				if (decision !== "approve" && decision !== "reject") {
					return webMcpError("decision must be either approve or reject.");
				}
				const assignmentIds = args["assignmentIds"];
				if (
					assignmentIds !== undefined &&
					(!Array.isArray(assignmentIds) ||
						assignmentIds.some((id) => typeof id !== "string" || id === ""))
				) {
					return webMcpError(
						"assignmentIds must be an array of non-empty strings.",
					);
				}
				const note = args["note"];
				if (note !== undefined && typeof note !== "string") {
					return webMcpError("note must be a string.");
				}
				const output = await (
					await resolveDeps()
				).respondApproval(
					{
						runId,
						decision,
						assignmentIds: assignmentIds as string[] | undefined,
						note,
					},
					...executeArgs(executeOptions),
				);
				return webMcpResult(
					{
						runId: output.run.id,
						conversationId: output.run.conversationId,
						status: output.run.status,
						childRunId: output.run.childRunId ?? null,
						delegatedTediId: output.run.delegatedTediId ?? null,
						assignments: output.assignments,
					},
					CHAT_DEEP_LINK,
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};
}

export function buildChatRunStatusTool(
	resolveDeps: ResolveChatWebMcpDeps,
): WebMcpToolDef {
	return {
		name: "get_chat_run_status",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"Read how a message is going after send_chat_message or delegate_task_to_tedi returned its runId, and its reply once there is one. Pass the conversationId they returned too.",
		inputSchema: {
			type: "object",
			properties: {
				runId: {
					type: "string",
					description: "Run id returned by a Chat mutation.",
				},
				conversationId: {
					type: "string",
					description:
						"Conversation id returned with the run id. Needed for chats whose id starts with ws:.",
				},
			},
			required: ["runId"],
			additionalProperties: false,
		},
		execute: async (args, executeOptions) => {
			try {
				const runId = args["runId"];
				if (typeof runId !== "string" || runId.trim() === "") {
					return webMcpError(
						"runId is required and must be a non-empty string.",
					);
				}
				const deps = await resolveDeps();
				const conversationId = args["conversationId"];
				if (
					typeof conversationId === "string" &&
					parseTediChatConversationId(conversationId)
				) {
					const sent = await deps.readWorkspaceMessage({
						conversationId,
						runId,
						signal: executeOptions?.signal,
					});
					return sent
						? webMcpResult({ ...sent }, chatDeepLink(conversationId))
						: webMcpError("This chat has no message with that runId.");
				}
				const { run } = await deps.readRun(
					{ runId },
					...executeArgs(executeOptions),
				);
				return webMcpResult(
					{
						runId: run.id,
						conversationId: run.conversationId,
						status: run.status,
						progress: run.progress ?? null,
						childRunId: run.childRunId ?? null,
						delegatedTediId: run.delegatedTediId ?? null,
						completedAt: run.completedAt ?? null,
					},
					CHAT_DEEP_LINK,
				);
			} catch (error) {
				return webMcpError(
					error instanceof Error ? error.message : String(error),
				);
			}
		},
	};
}
