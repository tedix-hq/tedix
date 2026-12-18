const RESTART_BASE_MS = 5_000;
const RESTART_MAX_MS = 15 * 60_000;
const EXIT_WINDOW_MS = 60 * 60_000;

/** A runner that has run this long counts as started cleanly. */
export const RUNNER_SETTLED_AFTER_MS = 60_000;
/** A runner exits with this code when its planned restart is ready. */
export const RUNNER_UPDATE_EXIT_CODE = 75;

/** A runner repeatedly asking to restart just after launch still backs off. */
export function isPlannedRunnerRestart(code: number | null, uptime: number) {
	return code === RUNNER_UPDATE_EXIT_CODE && uptime >= RUNNER_SETTLED_AFTER_MS;
}

/** Double the delay for each exit in the last hour, up to the cap. */
export function runnerRestartBackoff(
	previousExits: readonly number[],
	now: number,
) {
	const exits = previousExits.filter((at) => now - at < EXIT_WINDOW_MS);
	exits.push(now);
	const delay = Math.min(
		RESTART_BASE_MS * 2 ** (exits.length - 1),
		RESTART_MAX_MS,
	);
	return { exits, delay };
}
