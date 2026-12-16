/**
 * Answer a pending approval through MCP `tasks/update`.
 *
 * Tasks that wait on approval report `input_required` with one
 * `approval:<id>` form request per pending approval
 * (`@tedix/mcp-shared/task-approval-input`). This module turns the answer into
 * a call to the same durable approval endpoint the OS and the approval tools
 * use, under the person's own forwarded credential, so the API applies its
 * usual tenant, membership and approver checks.
 *
 * Only a person may answer here. An agent, kernel, owner-host session or
 * service caller is refused before any write: letting the agent that is
 * waiting approve its own request through a task handle would bypass the
 * approval it is waiting on. Those callers keep the governed approval tools.
 */
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { REVIEWED_RPC_ENDPOINT_SCOPES } from "@tedix/mcp-shared/auth/reviewed-rpc-endpoint-scopes";
import {
	parseTaskApprovalInputKey,
	selectTaskApprovalAnswer,
	type TaskApprovalAnswer,
} from "@tedix/mcp-shared/task-approval-input";
import { McpTaskError, type McpTaskState } from "@tedix/mcp-shared/tasks";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { callApiRpc } from "../lib/rpc";
import type { CallerIdentity } from "./caller-identity";

const TASK_APPROVAL_RPC_TIMEOUT_MS = 10_000;
const TASK_APPROVAL_RETRY_MESSAGE = "The approval was not recorded; try again";

export type TaskApprovalEndpoint =
	| "kernelRuntime/respondApproval"
	| "tediApprovals/resolve";

export interface TaskApprovalCaller {
	env: CloudflareEnv;
	organizationId: string;
	callerIdentity?: CallerIdentity;
	bearerToken?: string;
}

/** Approval ids a task state currently asks about. */
export function pendingTaskApprovalIds(state: McpTaskState): string[] {
	if (state.status !== "input_required" || !state.inputRequests) return [];
	return Object.keys(state.inputRequests)
		.map(parseTaskApprovalInputKey)
		.filter((id): id is string => Boolean(id));
}

/**
 * Pick the answer for an approval that is pending now, or throw a task error
 * the host can show. The pending set comes from a fresh read of the task.
 */
export function requireTaskApprovalAnswer(
	taskId: string,
	state: McpTaskState,
	inputResponses: Record<string, unknown>,
): { approvalId: string; answer: TaskApprovalAnswer } {
	const pending = pendingTaskApprovalIds(state);
	if (pending.length === 0) {
		throw new McpTaskError(
			-32_000,
			`Task is ${state.status}; it is not waiting for an approval.`,
			{ taskId, status: state.status },
		);
	}
	const selected = selectTaskApprovalAnswer(inputResponses, pending);
	if (selected.ok) return selected;
	const message =
		selected.reason === "not_pending"
			? "That approval is no longer pending. Read the task again and answer its current inputRequests."
			: selected.reason === "unreadable"
				? 'Answer with { action: "accept", content: { decision: "approve" | "reject" } } or { action: "decline" }.'
				: "inputResponses must answer one of the task's approval inputRequests.";
	throw new McpTaskError(-32_602, message, {
		taskId,
		pendingInputKeys: Object.keys(state.inputRequests ?? {}),
	});
}

function callerIsPerson(caller: CallerIdentity | undefined): boolean {
	if (!caller?.userId) return false;
	if (caller.authType !== "user" && caller.authType !== "oauth") return false;
	return !(
		caller.tediId ||
		caller.externalAgentPrincipalId ||
		caller.kernel ||
		caller.ownerHostSessionId
	);
}

/**
 * Record the person's decision through `endpoint`. Throws before any write
 * when the caller is not a person or lacks the endpoint's reviewed scope.
 */
export async function submitTaskApprovalAnswer(
	caller: TaskApprovalCaller,
	taskId: string,
	endpoint: TaskApprovalEndpoint,
	params: Record<string, unknown>,
	fallback: Record<string, unknown>,
): Promise<void> {
	const identity = caller.callerIdentity;
	if (!callerIsPerson(identity) || !caller.bearerToken) {
		throw new McpTaskError(
			-32_000,
			"Only a signed-in person can answer this approval through tasks/update. Agents use the governed approval tools.",
			{ taskId, ...fallback },
		);
	}
	const requiredScope = REVIEWED_RPC_ENDPOINT_SCOPES[endpoint];
	const scopes = identity?.scopes ?? [];
	if (!requiredScope || !hasScope(scopes, requiredScope)) {
		throw new McpTaskError(
			-32_000,
			`Answering this approval needs the ${requiredScope ?? endpoint} scope on this connection.`,
			{ taskId, requiredScope },
		);
	}
	let result: { data: unknown; status: number };
	try {
		result = await callApiRpc(caller.env, endpoint, params, {
			headers: {
				"X-Tedix-Org-Id": caller.organizationId,
				"X-Forwarded-Authorization": `Bearer ${caller.bearerToken}`,
				"X-Tedix-Caller-Type": "mcp-edge-user",
				...(scopes.length > 0
					? { "X-Tedix-Mcp-Caller-Scopes": scopes.join(" ") }
					: {}),
			},
			timeoutMs: TASK_APPROVAL_RPC_TIMEOUT_MS,
		});
	} catch {
		throw new McpTaskError(-32_603, TASK_APPROVAL_RETRY_MESSAGE, {
			taskId,
		});
	}
	if (result.status >= 500) {
		throw new McpTaskError(-32_603, TASK_APPROVAL_RETRY_MESSAGE, {
			taskId,
		});
	}
	if (result.status === 404) throw McpTaskError.notFound(taskId);
	if (result.status >= 400) {
		throw new McpTaskError(-32_000, upstreamMessage(result), {
			taskId,
			status: result.status,
		});
	}
}

function upstreamMessage(result: { data: unknown; status: number }): string {
	const data = result.data;
	if (isRecord(data)) {
		if (typeof data.message === "string" && data.message) return data.message;
		if (isRecord(data.json) && typeof data.json.message === "string") {
			return data.json.message;
		}
	}
	return `The approval was not recorded (status ${result.status}).`;
}
