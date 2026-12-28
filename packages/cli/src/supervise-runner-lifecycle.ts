import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readTail } from "./dispatcher-health-receipts";
import { EVENT_LOOP_EVENT } from "./event-loop-delay";
import { runnerSchema, type RunnerDuty } from "./supervise-runner-schema";
import { CLAMP_CHILDREN_ENV, utilityCommand } from "./utility-clamp";

const LOCK_WAIT_FILE = "lock-wait.state";
export const RUN_HEARTBEAT_FILE = "run-heartbeat.state";

/** The runners a starting runner waits for, and since when, before it may serve. */
export interface RunnerLockWait {
	pid: number;
	waiting: { pid: number; since: number }[];
}

/**
 * A starting runner records here whom it waits for; the supervisor reads it
 * to tell a waiting runner from a hung one. `undefined` clears the record.
 */
export function writeRunnerLockWait(
	directory: string,
	wait: RunnerLockWait | undefined,
): void {
	const path = join(directory, LOCK_WAIT_FILE);
	try {
		if (!wait) {
			rmSync(path, { force: true });
			return;
		}
		writeFileSync(`${path}.tmp`, JSON.stringify(wait), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	} catch {
		// Without the record the supervisor falls back to the activity check.
	}
}

export function readRunnerLockWait(
	directory: string,
	pid: number,
): RunnerLockWait | undefined {
	try {
		const wait = JSON.parse(
			readFileSync(join(directory, LOCK_WAIT_FILE), "utf8"),
		) as RunnerLockWait;
		if (wait.pid !== pid || !Array.isArray(wait.waiting)) return;
		return {
			pid,
			waiting: wait.waiting.filter(
				(row) =>
					Number.isSafeInteger(row?.pid) &&
					row.pid > 0 &&
					Number.isFinite(row.since),
			),
		};
	} catch {
		return;
	}
}

export const LANE_SERVE_COMMAND = /\s(?:lane|runner) serve(\s|$)/;

/**
 * True when `pid` is a `tedix runner serve` or older `tedix lane serve` process, so a reused pid is never
 * killed. Read with `ps`: the kernel argument read returns nothing for the
 * packaged CLI on macOS.
 */
export function runnerProcess(pid: number): boolean {
	const listed = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
		timeout: 2000,
		killSignal: "SIGKILL",
	});
	return listed.status === 0 && LANE_SERVE_COMMAND.test(listed.stdout);
}

/** Kills a runner's process group, or the pid alone when it leads none. */
export function killRunner(pid: number): void {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* Already gone. */
		}
	}
}

/** Whether the runner logged anything since `cutoff` besides its own pulse. */
function loggedSince(path: string, cutoff: number): boolean {
	return readTail(path)
		.split("\n")
		.some((line) => {
			// A timer writes this entry even while a pass hangs.
			if (!line || line.includes(`"event":"${EVENT_LOOP_EVENT}"`)) return false;
			// A line without a readable time still proves nothing about silence.
			return !(Date.parse(/"at":"([^"]+)"/.exec(line)?.[1] ?? "") < cutoff);
		});
}

/**
 * True when neither the dispatcher log nor the run heartbeat in `directory`
 * shows activity since `cutoff`. The event-loop entry is not activity. A file
 * access error cannot establish silence.
 */
export function runnerSilentSince(directory: string, cutoff: number): boolean {
	try {
		for (const file of [
			RUN_HEARTBEAT_FILE,
			"dispatcher.log",
			"dispatcher.log.1",
		]) {
			const path = join(directory, file);
			const activity = statSync(path, { throwIfNoEntry: false });
			if (
				activity &&
				activity.mtimeMs >= cutoff &&
				(file === RUN_HEARTBEAT_FILE || loggedSince(path, cutoff))
			)
				return false;
		}
	} catch {
		return false;
	}
	return true;
}

/**
 * When the runner in `directory` last wrote anything to its log. Its timer
 * writes an entry every ten seconds, so a log that stands still means the
 * process itself stands still, whatever its runs do.
 */
export function runnerLogWrittenAt(directory: string): number | undefined {
	let written: number | undefined;
	for (const file of ["dispatcher.log", "dispatcher.log.1"]) {
		try {
			const at = statSync(join(directory, file), {
				throwIfNoEntry: false,
			})?.mtimeMs;
			if (at !== undefined && at > (written ?? 0)) written = at;
		} catch {
			return undefined;
		}
	}
	return written;
}

/** Processor time `pid` has used so far, in milliseconds. */
export function processCpuMs(pid: number): number | undefined {
	const listed = spawnSync("ps", ["-p", String(pid), "-o", "cputime="], {
		encoding: "utf8",
		timeout: 2000,
		killSignal: "SIGKILL",
	});
	if (listed.status !== 0) return undefined;
	// `1:02.34`, `1:02:03` or `2-01:02:03`: days, hours, minutes, seconds.
	const [clock = "", days] = listed.stdout.trim().split("-").reverse();
	const parts = clock.split(":").map(Number);
	if (parts.length < 2 || parts.some((part) => !Number.isFinite(part)))
		return undefined;
	const seconds = parts.reduce((total, part) => total * 60 + part, 0);
	return (Number(days ?? 0) * 86_400 + seconds) * 1000;
}

/** The options this module needs from the runner serve parser in `lane-serve-options.ts`. */
export interface ServeLike {
	executor: RunnerDuty["executor"];
	coordinated: boolean;
	acceptProposed: boolean;
	project?: string;
	routingConfig?: string;
	tedi?: string;
	idleTakeoverMinutes?: number;
	checkoutCapBytes?: number;
	rules?: string;
	repo: string;
	scope: string[];
}

/** The `tedix` arguments that run this dispatcher in the foreground. */
export function runnerServeArgs(runner: RunnerDuty): string[] {
	return [
		"--organization",
		runner.organization,
		"--workspace",
		runner.workspace,
		"lane",
		"serve",
		"--executor",
		runner.executor,
		...(runner.rules ? ["--rules", runner.rules] : []),
		"--repo",
		runner.repo,
		...(runner.project ? ["--project", runner.project] : []),
		...(runner.routingConfig ? ["--routing-config", runner.routingConfig] : []),
		...(runner.tedi ? ["--tedi", runner.tedi] : []),
		...(runner.idleTakeoverMinutes
			? ["--idle-takeover-minutes", String(runner.idleTakeoverMinutes)]
			: []),
		...(runner.checkoutCapGb
			? ["--checkout-cap-gb", String(runner.checkoutCapGb)]
			: []),
		...(runner.coordinated ? ["--coordinated"] : []),
		...(runner.acceptProposed ? ["--accept-proposed"] : []),
	];
}

export function runnerDutyFromServeOptions(options: ServeLike): RunnerDuty {
	const selector = (name: string) => {
		const index = options.scope.indexOf(name);
		if (index < 0 || !options.scope[index + 1])
			throw new Error(`runner serve --install needs ${name}`);
		return options.scope[index + 1]!;
	};
	return runnerSchema.parse({
		workspace: selector("--workspace"),
		organization: selector("--organization"),
		executor: options.executor,
		...(options.rules ? { rules: options.rules } : {}),
		repo: options.repo,
		...(options.project ? { project: options.project } : {}),
		...(options.routingConfig ? { routingConfig: options.routingConfig } : {}),
		...(options.tedi ? { tedi: options.tedi } : {}),
		...(options.idleTakeoverMinutes
			? { idleTakeoverMinutes: options.idleTakeoverMinutes }
			: {}),
		...(options.checkoutCapBytes
			? { checkoutCapGb: options.checkoutCapBytes / 1024 ** 3 }
			: {}),
		coordinated: options.coordinated,
		acceptProposed: options.acceptProposed,
		enabled: true,
	});
}

export interface RunnerChild {
	pid: number;
	onExit(
		listener: (code: number | null, signal: NodeJS.Signals | null) => void,
	): void;
	stop(signal: NodeJS.Signals): void;
}
export type SpawnRunner = (
	command: string,
	args: string[],
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		log: string;
		stdoutLog?: string;
	},
) => RunnerChild;

/** Starts a process whole under the utility clamp. */
export const spawnClamped: SpawnRunner = (command, args, options) =>
	spawnAtOwnPriority(...utilityCommand(command, args), options);

/**
 * Starts a runner at its own priority, so a busy Mac does not stall it, and
 * has it clamp the heavy processes it starts.
 */
export const spawnRunner: SpawnRunner = (command, args, options) =>
	spawnAtOwnPriority(command, args, {
		...options,
		env: { ...options.env, [CLAMP_CHILDREN_ENV]: "1" },
	});

/** Starts a process with no clamp of its own. */
export const spawnAtOwnPriority: SpawnRunner = (
	command,
	args,
	{ cwd, env, log, stdoutLog },
) => {
	mkdirSync(join(log, ".."), { recursive: true, mode: 0o700 });
	const fd = openSync(log, "a", 0o600);
	let stdoutFd = fd;
	let child;
	try {
		if (stdoutLog) stdoutFd = openSync(stdoutLog, "a", 0o600);
		child = spawn(command, args, {
			cwd,
			env,
			detached: true,
			stdio: ["ignore", stdoutFd, fd],
		});
	} finally {
		if (stdoutFd !== fd) closeSync(stdoutFd);
		closeSync(fd);
	}
	child.unref();
	return {
		pid: child.pid ?? 0,
		onExit: (listener) => {
			child.once("error", () => listener(null, null));
			child.once("exit", listener);
		},
		stop: (signal) => {
			try {
				if (child.pid) process.kill(-child.pid, signal);
			} catch {
				/* Already gone. */
			}
		},
	};
};
