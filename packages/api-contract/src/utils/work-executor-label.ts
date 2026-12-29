import type { WorkExecutor } from "../schemas/work-execution";

export const WORK_EXECUTOR_LABELS: Record<WorkExecutor, string> = {
	human: "A person",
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

/** The agents a task waits for, as the object of "a computer that runs …". */
export function workExecutorAgents(executor: string): string {
	return executor === "any-local"
		? "local agents"
		: workExecutorLabel(executor as WorkExecutor);
}
