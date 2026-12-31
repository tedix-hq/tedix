import {
	spawn,
	spawnSync,
	type SpawnSyncOptionsWithStringEncoding,
	type SpawnSyncOptionsWithBufferEncoding,
	type SpawnSyncReturns,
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

type BoundedOptions =
	| SpawnSyncOptionsWithStringEncoding
	| SpawnSyncOptionsWithBufferEncoding;
type BoundedOutput<T> = T extends SpawnSyncOptionsWithStringEncoding
	? string
	: Buffer;

const boundedArgs = (command: string[], timeoutMs: number) => [
	fileURLToPath(new URL("./push-timeout.py", import.meta.url)),
	String(Math.max(0, Math.floor(timeoutMs))),
	"",
	...command,
];

export function runBounded<T extends BoundedOptions>(
	command: string[],
	timeoutMs: number,
	options: T,
): SpawnSyncReturns<BoundedOutput<T>> {
	return spawnSync(
		"python3",
		boundedArgs(command, timeoutMs),
		options,
	) as SpawnSyncReturns<BoundedOutput<T>>;
}

/** {@link runBounded} for a caller that runs something else meanwhile. */
export function runBoundedAsync(
	command: string[],
	timeoutMs: number,
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	error?: Error;
}> {
	return new Promise((done) => {
		const child = spawn("python3", boundedArgs(command, timeoutMs), {
			...options,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
		child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
		child.on("error", (error) =>
			done({ status: null, signal: null, stdout, stderr, error }),
		);
		child.on("close", (status, signal) =>
			done({ status, signal, stdout, stderr }),
		);
	});
}

/** A slow machine can try this operation again on a later publishing pass. */
export class PublishTimeout extends Error {
	constructor(
		step: string,
		elapsedMs: number,
		limitMs: number,
		detail?: string,
	) {
		super(
			`${step} timed out after ${(elapsedMs / 1000).toFixed(1)} s (limit ${(limitMs / 1000).toFixed(1)} s)${detail ? `: ${detail}` : ""}`,
		);
	}
}

/** Per-command limits share the deadline for one assigned publishing pass. */
export function assignedGit<T extends BoundedOptions>(
	args: string[],
	options: T,
	deadline: number,
	read: boolean,
	limit = 30_000,
) {
	return retryTimeout(
		gitStep(args),
		deadline,
		read ? [limit, 3 * limit] : [limit],
		(ms) => runBounded(["git", ...args], ms, options),
	);
}

export const PUSH_STARTUP_MS = 4 * 60_000;

export function startupGit<T extends BoundedOptions>(
	args: string[],
	options: T,
	deadline: number,
	limit = 5_000,
) {
	const step = gitStep(args);
	return retryTimeout(
		step,
		deadline,
		[limit, 3 * limit, 3 * limit],
		(ms) =>
			// Status may invoke fsmonitor.
			step.startsWith("git status")
				? runBounded(["git", ...args], ms, options)
				: runLocalBounded(["git", ...args], ms, options),
		true,
	);
}

export function runLocalBounded<T extends BoundedOptions>(
	[command, ...args]: [string, ...string[]],
	ms: number,
	options: T,
) {
	const result = spawnSync(command, args, {
		...options,
		timeout: ms,
		killSignal: "SIGKILL",
	}) as SpawnSyncReturns<BoundedOutput<T>>;
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
		result.status = TIMED_OUT;
	return result;
}

function gitStep(args: string[]) {
	const command = args.findIndex(
		(arg) => !arg.startsWith("-") && !arg.startsWith("core.hooksPath="),
	);
	const flag = args[command + 1];
	return `git ${args[command]}${flag?.startsWith("-") ? ` ${flag}` : ""}`;
}

export function retryTimeout<T extends { status: number | null }>(
	step: string,
	deadline: number,
	limits: number[],
	run: (ms: number) => T,
	startup = false,
): T {
	const started = performance.now();
	const timeout = (operation: string, ms: number) =>
		new PublishTimeout(
			operation,
			performance.now() - started,
			ms,
			startup ? "run bun run push again to retry" : undefined,
		);
	for (const [index, limit] of limits.entries()) {
		const ms = Math.min(limit, deadline - Date.now());
		if (ms <= 0) throw timeout(`Publishing before ${step}`, 0);
		const result = run(ms);
		if (result.status !== TIMED_OUT) return result;
		if (index === limits.length - 1 || Date.now() >= deadline)
			throw timeout(step, ms);
		console.log(
			`${new PublishTimeout(step, performance.now() - started, ms).message}; trying this read again`,
		);
	}
	throw new Error("Missing command timeout");
}
