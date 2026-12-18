import { McpCreateTaskResultSchema } from "@tedix/api-contract/schemas/mcp-tasks";
import { MCP_TASKS_EXTENSION } from "@tedix/mcp-shared/protocol";
import {
	assertMcpTaskAck,
	McpTaskResponseError,
	parseMcpTaskState,
	pollMcpTask,
} from "@tedix/mcp-shared/task-polling";
import type { McpTaskState } from "@tedix/mcp-shared/tasks";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { McpCallOptions } from "./home-client-options";
import type { NativeCallScope } from "./home-client-native-scope";
import type { HomeClientTransport } from "./home-client-transport";
import { resolveCliTaskInputResponses } from "./home-elicitation";

type TaskTransport = Pick<
	HomeClientTransport,
	"ensureModernProtocol" | "getTimeoutMs" | "rawModernRequest"
>;

export async function resolveTaskResult(
	transport: TaskTransport,
	result: unknown,
	options: McpCallOptions,
	scope?: NativeCallScope,
): Promise<unknown> {
	if (!isRecord(result) || result.resultType !== "task") return result;
	const created = McpCreateTaskResultSchema.safeParse(result);
	if (!created.success) {
		throw new McpTaskResponseError("tools/call", created.error.issues);
	}
	const outcome = await pollMcpTask({
		taskId: created.data.taskId,
		request: async (method, params, signal) => {
			if (scope && method === "tasks/cancel" && signal === undefined) {
				// Courtesy cancellation shares the original byte quota and absolute
				// deadline; it cannot create another operation window after expiry.
				const cleanup = scope.cancellationScope();
				if (!cleanup)
					throw (
						scope.signal.reason ??
						new Error("Native cancellation deadline elapsed")
					);
				try {
					return await transport.rawModernRequest(
						method,
						params,
						cleanup.signal,
						cleanup,
					);
				} finally {
					cleanup.close();
				}
			}
			return transport.rawModernRequest(method, params, signal, scope);
		},
		signal: options.signal,
		strict: true,
		timeoutMs: scope
			? Math.max(1, scope.deadlineAt - Date.now())
			: transport.getTimeoutMs(),
		resolveInput: ({ inputRequests }) =>
			resolveCliTaskInputResponses(
				options.destructiveApprovalReason,
				inputRequests,
			),
		// Ctrl-C already reports the abort; a failed courtesy cancel is noise.
		onCancelError: () => {},
	});
	switch (outcome.status) {
		case "completed":
			return outcome.result;
		case "input_required":
			// Convert the Task extension's pending-input state back to the
			// canonical tools/call outcome. The shared result normalizer then
			// fails closed instead of presenting an unexecuted task as success.
			return {
				resultType: "input_required",
				inputRequests: outcome.inputRequests,
			};
		case "timeout":
			return outcome.state ?? result;
		default:
			return outcome.state;
	}
}

export async function getTask(
	transport: TaskTransport,
	taskId: string,
	signal?: AbortSignal,
): Promise<McpTaskState> {
	const protocol = await transport.ensureModernProtocol(signal);
	if (!protocol.supportsTasks) {
		throw new Error(
			`MCP gateway does not advertise required extension ${MCP_TASKS_EXTENSION}`,
		);
	}
	const result = await transport.rawModernRequest(
		"tasks/get",
		{ taskId },
		signal,
	);
	return parseMcpTaskState(result, { strict: true });
}

export async function updateTask(
	transport: TaskTransport,
	taskId: string,
	inputResponses: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<void> {
	const protocol = await transport.ensureModernProtocol(signal);
	if (!protocol.supportsTasks) {
		throw new Error(
			`MCP gateway does not advertise required extension ${MCP_TASKS_EXTENSION}`,
		);
	}
	const result = await transport.rawModernRequest(
		"tasks/update",
		{ taskId, inputResponses },
		signal,
	);
	assertMcpTaskAck("tasks/update", result, { strict: true });
}

export async function cancelTask(
	transport: TaskTransport,
	taskId: string,
): Promise<void> {
	const protocol = await transport.ensureModernProtocol();
	if (!protocol.supportsTasks) {
		throw new Error(
			`MCP gateway does not advertise required extension ${MCP_TASKS_EXTENSION}`,
		);
	}
	const result = await transport.rawModernRequest("tasks/cancel", { taskId });
	assertMcpTaskAck("tasks/cancel", result, { strict: true });
}
