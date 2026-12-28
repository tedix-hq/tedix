import type { BadgeVariant } from "@/components/kumo/badge";

export type WorkItemState =
	| "running"
	| "ready"
	| "waiting"
	| "landed"
	| "completed"
	| "cancelled";

export const WORK_ITEM_STATE_LABELS: Record<WorkItemState, string> = {
	running: "Running",
	ready: "Ready",
	waiting: "Waiting",
	landed: "Change saved",
	completed: "Completed",
	cancelled: "Cancelled",
};

export const WORK_ITEM_STATE_VARIANTS: Record<WorkItemState, BadgeVariant> = {
	running: "success",
	ready: "info",
	waiting: "warning",
	landed: "secondary",
	completed: "success",
	cancelled: "outline",
};

const RUNNING = new Set(["running", "retrying"]);

/**
 * One state per Work Item, from the same facts its page reads: disposition,
 * the live Attempt (Work map) and the readiness check runners make. Returns
 * null while those reads are still loading, so no wrong state is shown.
 */
export function workItemState(input: {
	disposition: "proposed" | "accepted" | "completed" | "cancelled" | undefined;
	attemptState?: string | null;
	readiness?: { ready: boolean; state: string };
}): WorkItemState | null {
	if (input.disposition === "completed") return "completed";
	if (input.disposition === "cancelled") return "cancelled";
	if (input.disposition === "proposed") return "waiting";
	if (input.disposition !== "accepted") return null;
	if (input.attemptState && RUNNING.has(input.attemptState)) return "running";
	if (!input.readiness) return null;
	if (input.readiness.state === "landed_verifying") return "landed";
	return input.readiness.ready ? "ready" : "waiting";
}
