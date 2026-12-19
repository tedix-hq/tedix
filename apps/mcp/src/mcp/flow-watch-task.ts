/**
 * MCP task handle for a flow.watch run.
 *
 * flow.watch records a `generic-flow-watch-<runId>` routing row when the watch
 * starts. The watch ends inside skill-runtime, which reports the terminal
 * state to `/__internal/flow-watch/finished`; this module settles the row and
 * publishes `notifications/tasks` so a subscribed client learns the outcome
 * without polling flow.status. `tasks/get` reads the same row.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { GENERIC_TASK_PREFIX } from "./generic-task-id";
import {
	createGenericTask,
	getGenericTaskState,
	settleGenericTask,
} from "./generic-task-store";
import { publishMcpTaskNotification } from "../subscription-publisher";

const WATCH_TASK_TTL_MS = 25 * 60 * 60 * 1000;
const WATCH_TASK_POLL_INTERVAL_MS = 15_000;

export function flowWatchTaskId(runId: string): string {
	return `${GENERIC_TASK_PREFIX}flow-watch-${runId}`;
}

export async function registerFlowWatchTask(input: {
	env: CloudflareEnv;
	orgId: string;
	appId: string;
	runId: string;
}): Promise<string | null> {
	const taskId = flowWatchTaskId(input.runId);
	try {
		await createGenericTask({
			env: input.env as unknown as CoreStoreEnv,
			taskId,
			orgId: input.orgId,
			appId: input.appId,
			toolName: "flow.watch",
			inputArgs: { runId: input.runId },
			ttlMs: WATCH_TASK_TTL_MS,
			pollIntervalMs: WATCH_TASK_POLL_INTERVAL_MS,
		});
		return taskId;
	} catch {
		// The watch itself is already running; flow.status still reports it.
		return null;
	}
}

/**
 * Apply a terminal skill-run report from skill-runtime. Returns true only
 * when the report settles an open task row.
 */
export async function settleFlowWatchTask(
	env: CloudflareEnv,
	body: unknown,
): Promise<boolean> {
	if (!isRecord(body)) return false;
	const { organizationId, runId, status, output, error } = body;
	if (
		typeof organizationId !== "string" ||
		typeof runId !== "string" ||
		(status !== "completed" && status !== "failed" && status !== "cancelled")
	)
		return false;
	const taskId = flowWatchTaskId(runId);
	const store = env as unknown as CoreStoreEnv;
	const settled = await settleGenericTask(
		store,
		taskId,
		organizationId,
		status === "completed"
			? {
					status: "completed",
					result: isRecord(output) ? output : { output: output ?? null },
				}
			: status === "failed"
				? {
						status: "failed",
						error: {
							code: -32_603,
							message:
								typeof error === "string" && error
									? error.slice(0, 500)
									: "Watch failed",
						},
					}
				: { status: "cancelled" },
	);
	if (!settled) return false;
	await publishMcpTaskNotification({
		env,
		appId: settled.appId,
		organizationId,
		state: await getGenericTaskState(store, taskId, organizationId),
	});
	return true;
}
