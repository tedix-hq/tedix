import { isRecord } from "@tedix/api-contract/utils/is-record";

export const OS_GADGET_TASK_PREFIX = "os-gadget-";

/** apps/api endpoint the `run_os_gadget` operator tool dispatches (rpc transport). */
export const OS_GADGET_RUN_ENDPOINT = "osWorkspaces/gadgets/run";

/** Suggested poll cadence while the governed run is still pending. */
export const OS_GADGET_TASK_POLL_INTERVAL_MS = 2_500;

/** Non-terminal receipt statuses that mean the governed run is still pending. */
const DISPATCHED_PENDING_STATUSES = new Set([
	"queued",
	"awaiting_approval",
	"running",
]);

export function isOsGadgetTaskId(taskId: string): boolean {
	return taskId.startsWith(OS_GADGET_TASK_PREFIX);
}

/** Lineage run id of the dispatched governed skill run. */
function executionRunId(execution: Record<string, unknown>): string | null {
	const lineage = isRecord(execution.lineage) ? execution.lineage : null;
	const value = lineage?.runId;
	return typeof value === "string" && value ? value : null;
}

export interface DispatchedOsGadgetExecution {
	executionId: string;
	workspaceId: string;
	gadgetId: string;
	runId: string | null;
}

/**
 * Detect a governed pending receipt in a `gadgets/run` rpc result. A parked
 * receipt has no run id until approval settlement dispatches it, but it still
 * needs a durable MCP task handle so a headless caller can poll the exact
 * receipt through the decision and runtime phases.
 */
export function readDispatchedOsGadgetExecution(
	data: unknown,
): DispatchedOsGadgetExecution | null {
	if (!isRecord(data)) return null;
	const execution = data.execution;
	if (!isRecord(execution)) return null;
	const status = execution.status;
	if (typeof status !== "string" || !DISPATCHED_PENDING_STATUSES.has(status)) {
		return null;
	}
	const runId = executionRunId(execution);
	const executionId = typeof execution.id === "string" ? execution.id : "";
	const workspaceId =
		typeof execution.workspaceId === "string" ? execution.workspaceId : "";
	const gadgetId =
		typeof execution.gadgetId === "string" ? execution.gadgetId : "";
	if (!executionId || !workspaceId || !gadgetId) return null;
	return { executionId, workspaceId, gadgetId, runId };
}
