import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * While this file exists the person has paused the runners from the Tedix
 * app: the supervisor keeps no runner running and delivers nothing, but keeps
 * the machine tools answering, which only read. The file holds the pause time.
 */
export function runnersPausePath(configDir: string) {
	return join(configDir, "runners-paused");
}

/** When the person paused the runners, or undefined when they are not paused. */
export function readRunnersPause(
	configDir: string,
): { pausedAt: string } | undefined {
	const path = runnersPausePath(configDir);
	try {
		const written = Date.parse(readFileSync(path, "utf8").trim());
		return {
			pausedAt: new Date(
				Number.isNaN(written) ? statSync(path).mtimeMs : written,
			).toISOString(),
		};
	} catch {
		return undefined;
	}
}
