import { computer } from "./computer";
import { machineToolsPaused } from "./machine-tools-activity";
import { readRunners, servingRunner } from "./runners-file";
import { configDir } from "./shell";

/**
 * What a person still has to do before a tedi's browser calls can arrive here,
 * by the CLI's rule for `browser_tab`; null when nothing is missing.
 */
export function missingForTedis(): string | null {
	const serving = servingRunner(readRunners());
	if (!serving)
		return "Turn on an app for tasks in Settings > Agents, then share again.";
	if (serving.machineWriteMode !== "allow")
		return `In Settings > This ${computer} > Advanced, turn on “Let tedis edit files and run commands”, then share again.`;
	if (machineToolsPaused(configDir()))
		return `Remote requests are paused. Resume them in Settings > This ${computer}, then share again.`;
	return null;
}
