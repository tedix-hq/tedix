import type { McpTaskStatus } from "@tedix/mcp-shared/tasks";

// Prefix generic tasks so routing can distinguish them from Home and per-tedi runs.
export const GENERIC_TASK_PREFIX = "generic-";

/** Default protocol-visible TTL for a generic task (15 minutes). */
export const GENERIC_TASK_TTL_MS = 15 * 60 * 1000;
/** Suggested poll cadence while a generic task is still working. */
export const GENERIC_TASK_POLL_INTERVAL_MS = 2_000;

export function isGenericTaskId(taskId: string): boolean {
	return taskId.startsWith(GENERIC_TASK_PREFIX);
}

/** Mint a fresh `generic-<uuid>` task id. */
export function newGenericTaskId(): string {
	return `${GENERIC_TASK_PREFIX}${crypto.randomUUID()}`;
}

export function isGenericTaskExpired(
	expiresAt: string | null,
	status: McpTaskStatus,
): boolean {
	if (status !== "working" && status !== "input_required") return false;
	if (!expiresAt) return false;
	const ms = new Date(expiresAt).getTime();
	return Number.isFinite(ms) && ms <= Date.now();
}
