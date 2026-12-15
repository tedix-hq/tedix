import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	fstatSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { kernelProcessTable } from "./process-facts";
import { configDir } from "./supervise-drivers";
import {
	runnerKey,
	runnerSchema,
	type RunnerDuty,
} from "./supervise-runner-records";

/** Runner processes: spawning, finding, lock-wait records and logs. */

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

const LANE_SERVE_COMMAND = /\s(?:lane|runner) serve(\s|$)/;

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

/**
 * True when neither the dispatcher log nor the run heartbeat in `directory`
 * changed since `cutoff`. A file access error cannot establish silence.
 */
export function runnerSilentSince(directory: string, cutoff: number): boolean {
	try {
		for (const file of ["dispatcher.log", RUN_HEARTBEAT_FILE]) {
			const activity = statSync(join(directory, file), {
				throwIfNoEntry: false,
			});
			if (activity && activity.mtimeMs >= cutoff) return false;
		}
	} catch {
		return false;
	}
	return true;
}

/**
 * Older supervisors could forget an outliving child when they replaced its
 * record. The inherited stderr file still ties that process to this exact
 * config directory and dispatcher key. Descendants can inherit it too, so
 * callers must separately verify that a writer is a lane serve process.
 */
export function runnerLogOwners(
	logs: string[],
): Map<string, number[]> | undefined {
	const owners = new Map<string, number[]>();
	const paths = new Set(logs.filter((log) => existsSync(log)));
	if (!paths.size) return owners;
	const record = (path: string, pid: number) => {
		if (!paths.has(path)) return;
		const pids = owners.get(path) ?? [];
		pids.push(pid);
		owners.set(path, pids);
	};
	if (process.platform === "linux") {
		const processes = kernelProcessTable();
		if (!processes) return;
		for (const { pid, pgid, args } of processes) {
			if (pid <= 1 || pid !== pgid || !LANE_SERVE_COMMAND.test(args)) continue;
			try {
				record(readlinkSync(`/proc/${pid}/fd/2`), pid);
			} catch {
				/* Exited or owned by another user. */
			}
		}
		return owners;
	}
	// Narrow lsof to process-group leaders running lane serve. A whole-machine
	// descriptor scan can expire during a busy supervisor restart.
	const listed = spawnSync("ps", ["-axww", "-o", "pid=,pgid=,command="], {
		encoding: "utf8",
		timeout: 2000,
		killSignal: "SIGKILL",
	});
	if (listed.status !== 0) return;
	const candidates = listed.stdout.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		return match && match[1] === match[2] && LANE_SERVE_COMMAND.test(match[3]!)
			? [match[1]!]
			: [];
	});
	if (!candidates.length) return owners;
	const result = spawnSync(
		process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
		["-w", "-a", "-p", candidates.join(","), "-d", "2", "-Fpn", "--", ...paths],
		{
			encoding: "utf8",
			timeout: 5000,
			killSignal: "SIGKILL",
		},
	);
	if (result.error || result.signal) return;
	let pid = 0;
	for (const field of result.stdout?.split("\n") ?? []) {
		if (field.startsWith("p")) pid = Number(field.slice(1));
		if (!field.startsWith("n") || !Number.isSafeInteger(pid) || pid <= 1)
			continue;
		record(field.slice(1), pid);
	}
	return owners;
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

export function runnerLogPath(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
): string {
	return join(configDir(env), `dev.tedix.lane-serve.${runnerKey(runner)}.log`);
}

/** A runner's log larger than this is cut back to its newest lines. */
export const RUNNER_LOG_CAP_BYTES = 8 * 1024 * 1024;
/** How much of an over-cap runner log is kept; the newest lines diagnose best. */
export const RUNNER_LOG_KEEP_BYTES = 2 * 1024 * 1024;
const RUNNER_LOG_CAP_MARKER = "tedix supervisor capped this log past";

/**
 * Caps a runner's log in place. The dispatcher's inherited descriptor stays
 * open in append mode, so renaming only moves the growth to the rotated file;
 * rewriting the newest lines onto the same inode is what bounds it. A line
 * appended mid-rewrite can be lost, the same trade any rotation makes.
 */
export function capRunnerLog(path: string): void {
	try {
		const size = statSync(path).size;
		if (size <= RUNNER_LOG_CAP_BYTES) return;
		const fd = openSync(path, "r+");
		try {
			const kept = Math.min(RUNNER_LOG_KEEP_BYTES, size);
			const marker = Buffer.from(
				`${new Date().toISOString()} ${RUNNER_LOG_CAP_MARKER} ${RUNNER_LOG_CAP_BYTES} bytes; older lines were dropped\n`,
			);
			const buffer = Buffer.alloc(kept - marker.length);
			readSync(fd, buffer, 0, buffer.length, size - buffer.length);
			const newline = buffer.indexOf(0x0a);
			const tail = newline >= 0 ? buffer.subarray(newline + 1) : buffer;
			ftruncateSync(fd, 0);
			writeSync(fd, tail, 0, tail.length, 0);
			writeSync(fd, marker, 0, marker.length, tail.length);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Log hygiene is best effort; the runner keeps serving.
	}
}

export function lastRunnerErrorLine(path: string): string | null {
	try {
		const fd = openSync(path, "r");
		try {
			const size = fstatSync(fd).size;
			const buffer = Buffer.alloc(Math.min(size, 8192));
			const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
			const tail = stripVTControlCharacters(buffer.toString("utf8", 0, read));
			const line = tail
				.split(/\r?\n/)
				.reverse()
				.find((line) => line.trim() && !line.includes(RUNNER_LOG_CAP_MARKER));
			return line?.trim().slice(0, 400) ?? null;
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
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

/**
 * On macOS a runner starts under a utility QoS clamp, which every process it
 * starts inherits (harnesses, type-checks, test runs). Many runners at full
 * priority once starved system daemons until the watchdog panicked the Mac.
 * Utility still uses every core when the Mac is otherwise idle, unlike
 * background, which keeps work on the efficiency cores. `taskpolicy` execs
 * the runner, so the pid stays the runner's.
 */
const TASKPOLICY = "/usr/sbin/taskpolicy";
function lowPriorityCommand(
	command: string,
	args: string[],
): [string, string[]] {
	if (process.platform !== "darwin" || !existsSync(TASKPOLICY))
		return [command, args];
	return [TASKPOLICY, ["-c", "utility", command, ...args]];
}

export const spawnRunner: SpawnRunner = (
	command,
	args,
	{ cwd, env, log, stdoutLog },
) => {
	const [program, programArgs] = lowPriorityCommand(command, args);
	mkdirSync(join(log, ".."), { recursive: true, mode: 0o700 });
	const fd = openSync(log, "a", 0o600);
	let stdoutFd = fd;
	let child;
	try {
		if (stdoutLog) stdoutFd = openSync(stdoutLog, "a", 0o600);
		child = spawn(program, programArgs, {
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
