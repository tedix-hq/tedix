import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";

/**
 * The native agent-host integration names the `t3` executor, the way
 * people know the app. It is found like the desktop app finds its target.
 * A lane's report names its own host app and takes precedence.
 */
const T3_NAME =
	Object.values(
		import.meta.glob<string>("../integrations/*/host-name.ts", {
			eager: true,
			import: "T3_NAME",
		}),
	)[0] ?? "T3";

/** The agent host app's name, as the runner's integration reports it. */
export function t3Name(lanes: readonly DispatcherHealthReport[]): string {
	for (const lane of lanes)
		if (lane.duty?.hostAppName) return lane.duty.hostAppName;
	return T3_NAME;
}

const EXECUTOR_LABELS: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
	t3: T3_NAME,
	devin: "Devin",
	cursor: "Cursor",
	antigravity: "Antigravity",
	tedi: "Tedi",
	"any-local": "Any agent",
	supervisor: "Background helper",
};

export function runnerExecutorName(executor: string): string {
	return Object.hasOwn(EXECUTOR_LABELS, executor)
		? EXECUTOR_LABELS[executor]!
		: executor;
}

export function runnerDisplayName(lane: DispatcherHealthReport): string {
	const base =
		lane.executor === "t3" ? t3Name([lane]) : runnerExecutorName(lane.executor);
	const isScheduledTask =
		lane.duty?.kind === "task" ||
		(!lane.duty && lane.lane === "supervisor-lead");
	return isScheduledTask ? `Scheduled check · ${base}` : base;
}
