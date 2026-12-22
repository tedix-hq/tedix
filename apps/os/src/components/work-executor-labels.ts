import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";

export const WORK_EXECUTOR_LABELS: Record<WorkExecutor, string> = {
	human: "Human",
	tedi: "Tedi",
	codex: "Codex",
	cursor: "Cursor",
	antigravity: "Antigravity",
	opencode: "OpenCode",
	t3: "T3",
	"any-local": "Any local agent",
	devin: "Devin",
	"claude-code": "Claude Code",
};

export function workExecutorLabel(executor: WorkExecutor): string {
	return WORK_EXECUTOR_LABELS[executor] ?? executor;
}

/** A run's state in plain words, never the stored enum names. */
export function workRunStateLabel(run: {
	runtimeState: string;
	outcome?: string | null;
}): string {
	switch (run.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Landed, not verified yet";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "rejected":
			return "Rejected";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
	}
	switch (run.runtimeState) {
		case "queued":
			return "Queued";
		case "running":
			return "Running";
		case "waiting":
			return "Waiting";
		case "retrying":
			return "Retrying";
		default:
			return "Finished";
	}
}
