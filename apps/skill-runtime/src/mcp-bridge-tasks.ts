import { pollMcpTask } from "@tedix/mcp-shared/task-polling";
import {
	McpInputRequiredError,
	unwrapJsonRpcToolResult,
} from "@tedix/mcp-shared/tool-result";
import { MCP_BRIDGE_TIMEOUT_MS } from "./mcp-bridge-errors";
import { extractPendingTediTaskId } from "./mcp-bridge-utils";
import { type PostMcpJsonRpc, unwrapJsonRpcResult } from "./mcp-bridge-wire";

/**
 * `tasks/get` failures on an accepted tedi turn that do not end the turn: a
 * read deadline, a lost service-binding request, or a 429/5xx event read.
 * The bare listEvents form comes from MCP workers that predate the status
 * suffix, so its status is unknown. A 4xx with a status stays final.
 */
const TRANSIENT_TEDI_TASK_READ_ERROR =
	/^MCP error -32603: cognitive runtime (?:request timed out after \d+ms|request failed: .*|listEvents failed(?: with status (?:429|5\d\d))?)$/s;

/**
 * Await a protocol-native async task or a pending tedi turn over the same
 * transport. The completed tedi task inlines the assistant content, so callers
 * get the same shape as a settled in-band turn.
 */
export async function awaitMcpTaskToTerminal({
	postJsonRpc,
	taskId,
	name,
	targetUrl,
	recordTask,
	expectedTediRunId,
}: {
	postJsonRpc: PostMcpJsonRpc;
	taskId: string;
	name: string;
	targetUrl?: string;
	recordTask: (result: unknown, expectedRunId?: string) => Promise<void>;
	expectedTediRunId?: string;
}) {
	await recordTask({ taskId }, expectedTediRunId);
	const outcome = await pollMcpTask({
		taskId,
		request: async (method, taskParams) => {
			const { text, contentType } = await postJsonRpc(
				{
					jsonrpc: "2.0" as const,
					id: crypto.randomUUID(),
					method,
					params: taskParams,
				},
				{
					targetUrl,
					pendingTediTaskId: taskId.startsWith("tedi:") ? taskId : undefined,
				},
			);
			try {
				return unwrapJsonRpcResult(text, contentType);
			} catch (error) {
				// A failed read does not cancel the already accepted durable turn.
				if (
					method === "tasks/get" &&
					taskId.startsWith("tedi:") &&
					error instanceof Error &&
					TRANSIENT_TEDI_TASK_READ_ERROR.test(error.message)
				) {
					return { taskId, status: "working" };
				}
				throw error;
			}
		},
		timeoutMs: MCP_BRIDGE_TIMEOUT_MS,
		// Each poll is a service-binding subrequest out of the workflow step's
		// budget, so this caller polls slower than the interactive clients.
		defaultIntervalMs: 1_500,
		minIntervalMs: 750,
		maxIntervalMs: 3_000,
		// A tedi run's events flush asynchronously. Treat "Task not found"
		// immediately after dispatch as still working for the whole call budget.
		notFoundGraceMs: MCP_BRIDGE_TIMEOUT_MS,
	});
	if (outcome.status === "completed") {
		return unwrapJsonRpcToolResult(
			JSON.stringify({ result: outcome.result }),
			name,
		);
	}
	// A terminal failure is final: re-running the step would dispatch a new
	// turn and wait again, so the runner treats these codes as permanent.
	if (outcome.status === "failed" || outcome.status === "cancelled") {
		const error = outcome.state.error;
		const detail =
			error && typeof error === "object"
				? ((error as { message?: string }).message ?? JSON.stringify(error))
				: outcome.status;
		throw new Error(
			`MCP_TASK_${outcome.status.toUpperCase()}: ${name} task ${taskId} ${outcome.status}: ${detail}`,
		);
	}
	// The bridge has no human in the loop: fail closed on pending input.
	if (outcome.status === "input_required") {
		throw new McpInputRequiredError(name);
	}
	if (taskId.startsWith("tedi:")) {
		return {
			ok: true,
			accepted: true,
			pending: true,
			assistant: null,
			task: { id: taskId, pollWith: "tasks/get" },
		};
	}
	const lastStatus =
		typeof outcome.state?.status === "string"
			? outcome.state.status
			: "pending_events";
	throw new Error(
		`MCP_TASK_TIMEOUT: ${name} task ${taskId} did not reach a terminal state within ${MCP_BRIDGE_TIMEOUT_MS}ms (last status: ${lastStatus})`,
	);
}

// Pending tedi turns have an accepted task linkage and no in-band assistant
// content yet. Settled turns retain their in-band shape.
export function pendingTurnTaskId(
	result: unknown,
	unwrapped: unknown,
): string | null {
	if (!result || typeof result !== "object") return null;
	const reply =
		unwrapped && typeof unwrapped === "object"
			? (unwrapped as Record<string, unknown>)
			: null;
	const assistant =
		reply?.assistant && typeof reply.assistant === "object"
			? (reply.assistant as Record<string, unknown>)
			: null;
	const hasContent =
		(typeof assistant?.content === "string" &&
			assistant.content.trim().length > 0) ||
		(typeof reply?.content === "string" && reply.content.trim().length > 0);
	if (hasContent) return null;
	return (
		extractPendingTediTaskId(unwrapped) ??
		extractPendingTediTaskId(result) ??
		extractPendingTediTaskId(
			(result as Record<string, unknown>).structuredContent,
		)
	);
}
