import type {
	PanelState,
	RunnerRow,
	RunningTask,
	RunningTaskPhase,
	Status,
} from "./desktop-shell";

/** The coding tools on this Mac whose sessions can show, by executor id. */
export const sessionTools = (state: PanelState) =>
	state.setup.tools
		.filter((tool) => tool.found !== "absent")
		.map((tool) => tool.executor);

const PHASE_LABELS: Record<RunningTaskPhase, string> = {
	preparing: "Preparing",
	admitted: "Starting",
	running: "Running",
	settling: "Finishing",
};

export function taskPhaseLabel(
	phase: RunningTaskPhase | undefined,
): string | undefined {
	return phase ? PHASE_LABELS[phase] : undefined;
}

/** Compact elapsed duration for a running task or idle runner. */
export function formatDuration(elapsedMs: number): string {
	const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
	const minutes = Math.floor(safeMs / 60_000);
	if (minutes < 1) return "< 1 min";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/** Subtitle line for a running task in This Mac settings. */
export function runningTaskSummary(
	task: RunningTask,
	executorNames: Record<string, string>,
	now = Date.now(),
): string {
	const agent = task.executor
		? (executorNames[task.executor] ?? task.executor)
		: undefined;
	const phase = taskPhaseLabel(task.phase);
	const duration =
		task.startedAt !== undefined
			? formatDuration(now - task.startedAt)
			: undefined;
	return [agent, phase, duration].filter(Boolean).join(" · ");
}

const MAX_PROBLEM_LENGTH = 140;
/** Keeps a runner problem readable on one compact line. */
export function summarizeRunnerProblem(problem: string): string {
	const compact = problem.replace(/\s+/g, " ").trim();
	if (compact.length <= MAX_PROBLEM_LENGTH) return compact;
	return `${compact.slice(0, MAX_PROBLEM_LENGTH - 1).trimEnd()}…`;
}

export const RUNNER_INACTIVE_AFTER_MS = 45 * 60_000;

export interface RunnerAttentionRow {
	title: string;
	sub: string;
	tone: "warn";
	words: string;
}

function runnerHasActiveTask(
	runner: RunnerRow,
	activeTasks: readonly RunningTask[],
): boolean {
	return activeTasks.some((task) =>
		task.runnerKey && runner.key
			? task.runnerKey === runner.key
			: task.executor === runner.executor,
	);
}

/**
 * One line per enabled runner on this Mac that currently has a problem or has
 * not picked up a task for a while. Healthy, active runners produce no row.
 */
export function runnerAttentionRows(
	status: Pick<Status, "runners" | "activeTasks">,
	paused: boolean,
	executorNames: Record<string, string>,
	now = Date.now(),
): RunnerAttentionRow[] {
	const rows: RunnerAttentionRow[] = [];
	for (const runner of status.runners) {
		if (!runner.enabled) continue;
		const title = executorNames[runner.executor] ?? runner.executor;
		const problem = runner.problem?.trim();
		if (problem) {
			rows.push({
				title,
				sub: summarizeRunnerProblem(problem),
				tone: "warn",
				words: `runner problem ${runner.executor} ${title}`,
			});
			continue;
		}
		if (paused || !runner.running) continue;
		if (runnerHasActiveTask(runner, status.activeTasks)) continue;
		const reference = runner.lastAdmissionAt ?? runner.startedAt;
		if (reference === undefined) continue;
		const elapsed = now - reference;
		if (elapsed >= RUNNER_INACTIVE_AFTER_MS) {
			rows.push({
				title,
				sub: `No task picked up in ${formatDuration(elapsed)}`,
				tone: "warn",
				words: `runner idle inactive ${runner.executor} ${title}`,
			});
		}
	}
	return rows;
}
