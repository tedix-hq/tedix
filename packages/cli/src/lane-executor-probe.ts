import { laneCommand } from "./lane-command";
import { laneChildEnv } from "./lane-child-env";
import { antigravityCommand } from "./antigravity-config";
import { cursorCommand } from "./cursor-config";
import {
	builtInExecutors,
	type ExecutorAvailability,
	type LocalExecutor,
} from "./lane-routing";
import { machineWriteUnavailable } from "./lane-machine-tools";

/** The first `<binary> --version` probe gets this long before it is tried again. */
export const EXECUTOR_PROBE_TIMEOUT_MS = 5_000;
/** A probe that timed out is tried once more with this longer limit. */
export const EXECUTOR_PROBE_RETRY_TIMEOUT_MS = 15_000;
/** A passing probe is trusted this long before the binary is run again. */
export const EXECUTOR_PROBE_CACHE_MS = 5 * 60_000;
/** A probe that timed out twice is not run again for this long. */
export const EXECUTOR_PROBE_TIMEOUT_CACHE_MS = 30_000;

export function executorBinary(executor: LocalExecutor) {
	// Cursor's CLI is `agent` (or `cursor-agent`); prefer whichever exists.
	if (executor === "antigravity") return antigravityCommand() ?? "agy";
	if (executor === "cursor") return cursorCommand() ?? "agent";
	return Object.hasOwn(builtInExecutors, executor)
		? (builtInExecutors[executor as keyof typeof builtInExecutors].command ??
				executor)
		: executor;
}

export function probeTediLane(
	tedi: string | undefined,
	env: NodeJS.ProcessEnv,
	scope?: { workspace: string; organization: string },
	now?: number,
): ExecutorAvailability {
	const reason = tedi
		? machineWriteUnavailable(env, scope, now)
		: "Choose a tedi slug with --tedi or in lane-routing.json";
	return reason ? { available: false, reason } : { available: true };
}

/**
 * A timeout says the machine is busy, not that the binary is gone: the probe
 * runs once more with a longer limit, and a second timeout is reported as
 * transient so routing waits instead of failing the Work.
 */
export async function probeExecutorVersion(
	command: string,
	timeoutMs = EXECUTOR_PROBE_TIMEOUT_MS,
	retryTimeoutMs = EXECUTOR_PROBE_RETRY_TIMEOUT_MS,
): Promise<ExecutorAvailability> {
	const probe = `${command} --version`;
	const run = async (limit: number) => {
		const started = Date.now();
		const result = await laneCommand(command, ["--version"], {
			env: laneChildEnv(),
			timeout: limit,
		});
		return { result, elapsedMs: Date.now() - started };
	};
	const timedOut = (result: Awaited<ReturnType<typeof run>>["result"]) =>
		(result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
	let { result, elapsedMs } = await run(timeoutMs);
	const retried = timedOut(result);
	if (retried) ({ result, elapsedMs } = await run(retryTimeoutMs));
	if (result.status === 0)
		return retried
			? {
					available: true,
					slow: `${probe} timed out at ${timeoutMs} ms, then passed in ${elapsedMs} ms`,
				}
			: { available: true };
	if (timedOut(result))
		return {
			available: false,
			transient: true,
			// No elapsed time: the reason must stay identical between passes so
			// it is logged once.
			reason: `${probe} timed out twice (limits ${timeoutMs} ms, then ${retryTimeoutMs} ms); the machine is busy, trying again later`,
		};
	if (result.error)
		return {
			available: false,
			reason: `${probe} failed to start after ${elapsedMs} ms: ${result.error.message}`,
		};
	if (result.signal)
		return {
			available: false,
			reason: `${probe} killed by signal ${result.signal} after ${elapsedMs} ms`,
		};
	return {
		available: false,
		reason: `${probe} exited ${result.status} after ${elapsedMs} ms`,
	};
}

/**
 * Cache only a passing probe. Re-running `<binary> --version` on every pass
 * lets one slow spawn on a busy machine drop a healthy executor, while an
 * uncached failure is re-probed on the next pass so a returning binary is
 * seen right away. A probe that timed out twice is the exception: it blocks
 * the runner for both limits, so its answer is reused for a short while.
 */
export function cachedExecutorProbe<Executor extends string = LocalExecutor>(
	probe: (
		executor: Executor,
	) => ExecutorAvailability | Promise<ExecutorAvailability> = (executor) =>
		probeExecutorVersion(executorBinary(executor as LocalExecutor)),
	cacheMs = EXECUTOR_PROBE_CACHE_MS,
	now: () => number = Date.now,
	timeoutCacheMs = EXECUTOR_PROBE_TIMEOUT_CACHE_MS,
): (executor: Executor) => Promise<ExecutorAvailability> {
	const cache = new Map<Executor, number>();
	const pending = new Map<Executor, Promise<ExecutorAvailability>>();
	const busy = new Map<
		Executor,
		{ at: number; result: ExecutorAvailability }
	>();
	return async (executor) => {
		const at = cache.get(executor);
		if (at !== undefined && now() - at < cacheMs) return { available: true };
		const waiting = busy.get(executor);
		if (waiting && now() - waiting.at < timeoutCacheMs) return waiting.result;
		const existing = pending.get(executor);
		if (existing) return existing;
		const running = Promise.resolve().then(() => probe(executor));
		pending.set(executor, running);
		let result: ExecutorAvailability;
		try {
			result = await running;
		} finally {
			pending.delete(executor);
		}
		if (result.available) cache.set(executor, now());
		else cache.delete(executor);
		if (result.transient) busy.set(executor, { at: now(), result });
		else busy.delete(executor);
		return result;
	};
}
