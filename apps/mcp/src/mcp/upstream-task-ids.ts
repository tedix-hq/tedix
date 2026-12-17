import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { McpTaskStatus } from "@tedix/mcp-shared/tasks";
import type { CallerIdentity } from "./caller-identity";

export const UPSTREAM_TASK_PREFIX = "upstream-";

export function isUpstreamTaskId(taskId: string): boolean {
	return taskId.startsWith(UPSTREAM_TASK_PREFIX);
}

/** Mint a fresh `upstream-<uuid>` task id. */
export function newUpstreamTaskId(): string {
	return `${UPSTREAM_TASK_PREFIX}${crypto.randomUUID()}`;
}

const MCP_TASK_STATUSES: ReadonlySet<string> = new Set([
	"working",
	"input_required",
	"completed",
	"failed",
	"cancelled",
]);

export function taskStatus(value: unknown): McpTaskStatus {
	return typeof value === "string" && MCP_TASK_STATUSES.has(value)
		? (value as McpTaskStatus)
		: "working";
}

export function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** A task the upstream created for a `tools/call`, in either wire dialect. */
export interface UpstreamCreatedTask {
	taskId: string;
	status: McpTaskStatus;
	createdAt?: string;
	lastUpdatedAt?: string;
	ttlMs: number | null;
	pollIntervalMs?: number;
	statusMessage?: string;
}

/**
 * Detect a CreateTaskResult in a `tools/call` result. Two dialects:
 * the Tedix envelope (`resultType: "task"` with fields at top level) and the
 * spec vocabulary (`{task: {...}}` with `ttl`/`pollInterval` names). Returns
 * null for a normal synchronous result.
 */
export function readUpstreamCreateTaskResult(
	result: unknown,
): UpstreamCreatedTask | null {
	if (!isRecord(result)) return null;
	if (
		result.resultType === "task" &&
		typeof result.taskId === "string" &&
		result.taskId
	) {
		return {
			taskId: result.taskId,
			status: taskStatus(result.status),
			createdAt: stringField(result.createdAt),
			lastUpdatedAt: stringField(result.lastUpdatedAt),
			ttlMs: typeof result.ttlMs === "number" ? result.ttlMs : null,
			pollIntervalMs:
				typeof result.pollIntervalMs === "number"
					? result.pollIntervalMs
					: undefined,
			statusMessage: stringField(result.statusMessage),
		};
	}
	const task = isRecord(result.task) ? result.task : null;
	if (task && typeof task.taskId === "string" && task.taskId) {
		return {
			taskId: task.taskId,
			status: taskStatus(task.status),
			createdAt: stringField(task.createdAt),
			lastUpdatedAt: stringField(task.lastUpdatedAt),
			ttlMs: typeof task.ttl === "number" ? task.ttl : null,
			pollIntervalMs:
				typeof task.pollInterval === "number" ? task.pollInterval : undefined,
			statusMessage: stringField(task.statusMessage),
		};
	}
	return null;
}

/**
 * The human whose personal access the caller may replay. Mirrors
 * `credentialActingUserId` in handler-connection-credentials: a tedi or M2M
 * caller's `userId` names a machine record, not an acting human.
 */
export function actingUserId(
	caller: CallerIdentity | undefined,
): string | undefined {
	if (!caller?.userId) return undefined;
	if (caller.authType === "oauth" || caller.authType === "user") {
		return caller.userId;
	}
	if (caller.authType === "service" && caller.kernel === true) {
		return caller.userId;
	}
	return undefined;
}
