import {
	spawnSync,
	type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpus, loadavg } from "node:os";

export const PUSH_HOLD_MS = 9 * 60_000;
export const TIMED_OUT = 124;
export const GATE_TIMEOUT_MS = 90_000;
export const GIT_TIMEOUT_MS = 20_000;
export const CANDIDATE_TIMEOUT_MS = 4 * 60_000;

/**
 * Leave quiet-host budgets alone and stretch them with load per core, up to
 * four times so one hung gate cannot hold the queue for long. An uncached
 * lint:repo took 85 to 156 s at loads 43 to 72 on 18 cores.
 */
export function pushLoadBudget(
	ms: number,
	load = loadavg()[0] ?? 0,
	cores = cpus().length,
): number {
	return Math.round(ms * Math.min(4, Math.max(1, load / Math.max(1, cores))));
}

export function runBounded(
	command: string[],
	timeoutMs: number,
	options: SpawnSyncOptionsWithStringEncoding,
) {
	return spawnSync(
		"python3",
		[
			fileURLToPath(new URL("./push-timeout.py", import.meta.url)),
			String(Math.max(0, Math.floor(timeoutMs))),
			"",
			...command,
		],
		options,
	);
}
