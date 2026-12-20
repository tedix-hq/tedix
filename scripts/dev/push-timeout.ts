import {
	spawnSync,
	type SpawnSyncOptionsWithStringEncoding,
} from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadavg } from "node:os";

export const PUSH_HOLD_MS = 9 * 60_000;
export const TIMED_OUT = 124;
export const GATE_TIMEOUT_MS = 90_000;
export const GIT_TIMEOUT_MS = 20_000;
export const CANDIDATE_TIMEOUT_MS = 4 * 60_000;

/** Leave quiet-host budgets alone and allow more time under sustained contention. */
export function pushLoadBudget(ms: number, load = loadavg()[0] ?? 0): number {
	return ms * (load > 120 ? 3 : load >= 60 ? 2 : 1);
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
