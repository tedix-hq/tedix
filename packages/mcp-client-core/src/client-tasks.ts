import type { McpTaskState } from "@tedix/mcp-shared/tasks";
import type { McpClientManager } from "./client-manager";
import type { McpServerConfig } from "./types";

/** Read a persisted MCP Task without replaying the originating tool call. */
export async function getTask(
	manager: McpClientManager,
	serverId: string,
	taskId: string,
): Promise<McpTaskState> {
	return manager.tasks.getTask(serverId, taskId);
}

/**
 * Resume polling a task id persisted by the host across reloads or reconnects.
 * Uses the same bounded polling and MRTR input resolver as a new tool call.
 */
export async function resumeTask(
	manager: McpClientManager,
	serverId: string,
	taskId: string,
	options?: {
		signal?: AbortSignal;
		onTaskInputRequired?: McpServerConfig["onTaskInputRequired"] | null;
	},
): Promise<unknown> {
	return manager.tasks.resumeTask(serverId, taskId, options);
}

/** Submit MRTR input responses for a persisted task. */
export async function updateTask(
	manager: McpClientManager,
	serverId: string,
	taskId: string,
	inputResponses: Record<string, unknown>,
): Promise<void> {
	return manager.tasks.updateTask(serverId, taskId, inputResponses);
}

/** Cancel a persisted task explicitly. Unlike abort cleanup, errors surface. */
export async function cancelTask(
	manager: McpClientManager,
	serverId: string,
	taskId: string,
): Promise<void> {
	return manager.tasks.cancelTask(serverId, taskId);
}

export function taskServerConfig(
	manager: McpClientManager,
	serverId: string,
): McpServerConfig {
	const conn = manager.connections.get(serverId);
	if (!conn) throw new Error(`Connection "${serverId}" not found.`);
	return conn.config;
}

/**
 * MCP 2026-07-28 Tasks (client side). If a tool result is a
 * `resultType: "task"` envelope, drive it through the shared
 * `@tedix/mcp-shared/task-polling` policy (backoff, not-found, abort →
 * `tasks/cancel`, `input_required` via `onTaskInputRequired`) and return the
 * completed tool result; any other outcome surfaces the task state.
 */
export async function resolveTaskResult(
	manager: McpClientManager,
	config: McpServerConfig,
	result: unknown,
	signal?: AbortSignal,
): Promise<unknown> {
	return manager.tasks.resolveTaskResult(config, result, signal);
}
