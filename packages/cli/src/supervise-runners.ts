import { MachineFolderNameSchema } from "@tedix/api-contract/schemas/machines";
import { runnerExecutorSchema } from "@tedix/api-contract/schemas/runner-policy";
import { tediSlugSchema } from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
	readRunnerPolicy,
	runnerOnMenu,
	RunnerPolicyCache,
} from "./runner-policy-client";
import { laneChildEnv } from "./lane-child-env";
import { fileLockOwnerPid } from "./local-file-lock";
import { kernelProcessTable } from "./process-facts";
import { CLI_VERSION, selfCommand } from "./shared";
import { alive, configDir, supervisorLog } from "./supervise-drivers";
import {
	readDutyStatuses,
	recordDutyStatus,
	RUNNER_DISABLED_PROBLEM,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";
import { laneProcessIdentity } from "./lane-process-recovery";
import {
	dispatcherCliVersion,
	dispatcherNextCheckAt,
	dispatcherRestartSignal,
	dispatcherAdmissionProblem,
} from "./dispatcher-health";

/**
 * Runners as duties of the one supervisor. A runner is the process on this
 * machine that picks up accepted Work for one executor and carries it out
 * (`tedix lane serve`).
 *
 * `~/.tedix/supervisor-runners.json` lists the
 * dispatchers, and the supervisor starts each as a child, restarts it with a
 * backoff when it exits, stops it when it leaves the list, and adopts a child
 * that outlived a crashed supervisor instead of starting a second one. The
 * dispatcher keeps its directory, log and health source, so dispatcher health
 * reads the same way as before.
 */

export const RUNNERS_FILE = "supervisor-runners.json";
/** Child records live beside the supervisor's own state, never in a runner's
 * directory: the runner treats every `.json` there as a Work receipt. */
export const RUNNER_RECORDS_DIR = ["supervisor", "runners"] as const;

/** Storage migration must wait while a previous supervisor's runners are alive. */
export function hasRetainedRunners(env: NodeJS.ProcessEnv): boolean {
	const directory = join(configDir(env), ...RUNNER_RECORDS_DIR);
	if (!existsSync(directory)) return false;
	return readdirSync(directory).some((file) => {
		try {
			const { pid } = JSON.parse(readFileSync(join(directory, file), "utf8"));
			return Number.isSafeInteger(pid) && pid > 1 && alive(pid);
		} catch {
			return false;
		}
	});
}
/**
 * A dispatcher that exits is restarted after this long, doubling per exit
 * within the exit window, up to RUNNER_RESTART_MAX_MS. Short: a stopped
 * runner's tasks wait for its replacement to continue them.
 */
export const RUNNER_RESTART_BASE_MS = 5_000;
/** A runner that has run this long counts as started cleanly. */
export const RUNNER_SETTLED_AFTER_MS = 60_000;
export const RUNNER_RESTART_MAX_MS = 15 * 60_000;
/** How long an overdue runner must also be silent before we request a restart. */
export const RUNNER_PASS_GRACE_MS = 3.5 * 60_000;
/**
 * A runner exits with this code once its runs finish or the restart wait ends.
 * A settled runner skips the usual crash backoff.
 */
export const RUNNER_UPDATE_EXIT_CODE = 75;
/**
 * How long a stopping runner waits for its Work in progress before it exits.
 * Short: the next runner continues running tasks in the same session and
 * checkout, and no runner takes new Work while this one drains.
 */
export const RUNNER_STOP_DRAIN_MS = 10_000;
/** A stopping runner still alive this long after its drain time is hung. */
export const RUNNER_PREDECESSOR_GRACE_MS = 30_000;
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
function runnerProcess(pid: number): boolean {
	const listed = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
		timeout: 2000,
		killSignal: "SIGKILL",
	});
	return listed.status === 0 && LANE_SERVE_COMMAND.test(listed.stdout);
}

/**
 * Older supervisors could forget an outliving child when they replaced its
 * record. The inherited stderr file still ties that process to this exact
 * config directory and dispatcher key. Descendants can inherit it too, so
 * callers must separately verify that a writer is a lane serve process.
 */
function runnerLogOwners(logs: string[]): Map<string, number[]> | undefined {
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

/** A longer gap between checks means this machine slept; passes restart from waking. */
const CHECK_GAP_MS = 90_000;
/** Exits older than this no longer lengthen the backoff. */
export const EXIT_WINDOW_MS = 60 * 60_000;

const text = z.string().trim().min(1);
const runnerKeyPattern = /^[0-9a-f]{16}$/;
const runnerSchema = z.object({
	key: z.string().regex(runnerKeyPattern).optional(),
	workspace: text,
	organization: text,
	executor: runnerExecutorSchema,
	tedi: tediSlugSchema.optional(),
	rules: text.optional(),
	repo: text.refine(isAbsolute, "repo must be an absolute path"),
	project: text.optional(),
	routingConfig: text.optional(),
	idleTakeoverMinutes: z.number().int().min(1).max(1440).optional(),
	checkoutCapGb: z
		.number()
		.positive()
		.max(1024 * 1024)
		.optional(),
	coordinated: z.boolean().default(false),
	acceptProposed: z.boolean().default(false),
	enabled: z.boolean().default(true),
	/** Keep this enrolled runner enabled on this machine even if the organization omits it. */
	runnerMenuOverride: z.boolean().optional(),
	/** The name a tedi uses for this machine; the host name when unset. */
	machineName: text.max(100).optional(),
	/**
	 * `allow` lets a tedi change files and run commands in its own workspace
	 * on this machine. Off when unset. Set only by editing this file.
	 */
	machineWriteMode: z.enum(["allow", "off"]).optional(),
	machineFolders: z
		.record(MachineFolderNameSchema, text.refine(isAbsolute))
		.optional(),
});
const fileSchema = z.object({
	version: z.literal(1),
	runners: z.array(runnerSchema),
});
export type RunnerDuty = z.infer<typeof runnerSchema>;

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

function laneScope(
	runner: Pick<RunnerDuty, "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	const traits = agentTraits(runner.executor);
	if (traits.dispatcherPerProject && runner.project)
		return `${runner.executor}:${runner.project}`;
	if (runner.executor === "any-local" && (runner.project ?? runner.repo))
		return `${runner.executor}:${runner.project ?? "-"}:${runner.repo ?? "-"}`;
	return runner.executor;
}

function laneHash(input: string) {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function derivedRunnerKey(
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	return laneHash(
		`${runner.organization}:${runner.workspace}:${laneScope(runner)}`,
	);
}

/**
 * The dispatcher directory name: one lane per workspace, organization and
 * executor, or an explicit folder key saved on the duty. T3 runner duties use
 * one dispatcher per project. Scoped any-local duties carry both the project
 * and the repo in their key.
 */
export function runnerKey(
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo" | "key">>,
) {
	return runner.key ?? derivedRunnerKey(runner);
}

export function enrolledRunnerKey(
	env: NodeJS.ProcessEnv,
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	const derived = derivedRunnerKey(runner);
	try {
		const duty = readRunnerDuties(env).find(
			(entry) => derivedRunnerKey(entry) === derived,
		);
		if (duty) return runnerKey(duty);
	} catch {}
	return derived;
}

/**
 * The key a lane kept before the workspace joined it. `moveDispatcherLane`
 * moves a lane's saved state from this folder name to `runnerKey`'s.
 */
export function workspacelessRunnerKey(
	runner: Pick<RunnerDuty, "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	return laneHash(`${runner.organization}:${laneScope(runner)}`);
}

/** Repository Work can use duties sharing the matching checkout. Otherwise a
 * project-specific duty takes precedence over organization-wide duties. */
export function runnersForWork(
	duties: RunnerDuty[],
	organization: string,
	projectId: string,
	workspace?: string,
	checkout?: string,
): RunnerDuty[] {
	const candidates = duties.filter(
		(duty) =>
			duty.enabled &&
			duty.organization === organization &&
			(!workspace || duty.workspace === workspace) &&
			(checkout
				? resolve(duty.repo) === resolve(checkout)
				: !duty.project || duty.project === projectId),
	);
	if (checkout) return candidates;
	const scoped = candidates.filter((duty) => duty.project === projectId);
	return scoped.length ? scoped : candidates;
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

function lastRunnerErrorLine(path: string): string | null {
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

function runnersPath(env: NodeJS.ProcessEnv): string {
	return join(configDir(env), RUNNERS_FILE);
}

/** Throws when the file exists but does not parse: a typo must not silently stop every runner. */
export function readRunnerDuties(env: NodeJS.ProcessEnv): RunnerDuty[] {
	const path = runnersPath(env);
	if (!existsSync(path)) return [];
	return fileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).runners;
}

function writeRunnerDuties(
	env: NodeJS.ProcessEnv,
	runners: RunnerDuty[],
): void {
	const path = runnersPath(env);
	mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
	writeFileSync(
		`${path}.tmp`,
		`${JSON.stringify(
			{
				version: 1,
				runners,
			},
			null,
			"\t",
		)}\n`,
		{ mode: 0o600 },
	);
	renameSync(`${path}.tmp`, path);
}

const LOCK_STALE_MS = 30_000;

/**
 * Runs `edit` while holding a lock beside the runners file, so two `tedix`
 * commands (or an install and a verb) never overwrite each other's change.
 * A lock older than 30 seconds belongs to a crashed command and is taken over.
 */
export function withRunnersLock<T>(env: NodeJS.ProcessEnv, edit: () => T): T {
	const lock = `${runnersPath(env)}.lock`;
	mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS)
					rmSync(lock, { recursive: true, force: true });
			} catch {
				/* Released meanwhile. */
			}
			if (Date.now() > deadline)
				throw new Error(`${lock} is held by another tedix command`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
	try {
		return edit();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

/** Adds or replaces the duty with the same dispatcher key. */
export function writeRunnerDuty(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
): { replaced: boolean } {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const key = runnerKey(runner);
		const derived = derivedRunnerKey(runner);
		const index = runners.findIndex(
			(entry) =>
				runnerKey(entry) === key || derivedRunnerKey(entry) === derived,
		);
		// Keep machine settings that are edited in this file across a reinstall.
		if (index >= 0)
			runners[index] = {
				key: runners[index]!.key,
				machineName: runners[index]!.machineName,
				runnerMenuOverride: runners[index]!.runnerMenuOverride,
				machineWriteMode: runners[index]!.machineWriteMode,
				machineFolders: runners[index]!.machineFolders,
				...runner,
			};
		else runners.push(runner);
		writeRunnerDuties(env, runners);
		return { replaced: index >= 0 };
	});
}

/** The enrolled runner a key names: the full key or a unique prefix of it. */
export function findRunnerDuty(
	runners: RunnerDuty[],
	key: string,
): RunnerDuty | undefined {
	const exact = runners.find((entry) => runnerKey(entry) === key);
	if (exact) return exact;
	const matches = key
		? runners.filter((entry) => runnerKey(entry).startsWith(key))
		: [];
	return matches.length === 1 ? matches[0] : undefined;
}

export function removeRunnerDuty(env: NodeJS.ProcessEnv, key: string): boolean {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const target = findRunnerDuty(runners, key);
		if (!target) return false;
		writeRunnerDuties(
			env,
			runners.filter((entry) => entry !== target),
		);
		return true;
	});
}

/** Turns an enrolled runner on or off; false when no runner has that key. */
export function setRunnerEnabled(
	env: NodeJS.ProcessEnv,
	key: string,
	enabled: boolean,
): boolean {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const target = findRunnerDuty(runners, key);
		if (!target) return false;
		if (target.enabled !== enabled) {
			target.enabled = enabled;
			writeRunnerDuties(env, runners);
		}
		return true;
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

interface Running {
	runner: RunnerDuty;
	pid: number;
	startedAt: number;
	identity?: string;
	/** The CLI version the runner reported, once logged. */
	version?: string;
	restartRequested?: boolean;
	/** Set for children this supervisor spawned; an adopted child is only watched by pid. */
	child?: RunnerChild;
}

export interface RunnerDutiesDeps {
	env: NodeJS.ProcessEnv;
	now?: () => number;
	log?: (line: string) => void;
	spawn?: SpawnRunner;
	identity?: typeof laneProcessIdentity;
	/** The `tedix` program; defaults to this CLI. */
	program?: () => [string, string[]];
	/** Whether a pid is a runner process; tests replace the kernel read. */
	runnerProcess?: (pid: number) => boolean;
	/** Kills a runner's process group; tests record the call. */
	kill?: (pid: number) => void;
	runnerLogOwners?: typeof runnerLogOwners;
	signalRunner?: (pid: number, signal: NodeJS.Signals) => void;
}

/** Keeps the configured dispatchers running; one instance per supervisor. */
export class RunnerDuties {
	private readonly running = new Map<string, Running>();
	private readonly retiring = new Map<
		string,
		Map<number, { identity: string; since: number }>
	>();
	private readonly exits = new Map<string, number[]>();
	private readonly restartAt = new Map<string, number>();
	private configError: string | undefined;
	private readonly policyCache = new RunnerPolicyCache();
	private readonly policyErrors = new Map<string, string>();
	private readonly reported = new Set<string>();
	private checkedAt = 0;
	private awakeAt = 0;

	constructor(private readonly deps: RunnerDutiesDeps) {
		try {
			for (const row of readDutyStatuses(deps.env)) {
				if (row.kind !== "service") continue;
				this.exits.set(row.id, row.exits);
				if (row.retryAt) this.restartAt.set(row.id, Date.parse(row.retryAt));
			}
		} catch {
			this.log("saved duty status unavailable; restart history is unknown");
		}
	}

	private record(
		runner: RunnerDuty,
		update: Partial<SupervisorDutyStatus>,
		now = this.now(),
	) {
		try {
			recordDutyStatus(
				this.deps.env,
				{
					id: runnerKey(runner),
					kind: "service",
					workspace: runner.workspace,
					organization: runner.organization,
					executor: runner.executor,
				},
				update,
				now,
				(line) => this.log(line),
			);
		} catch {
			this.log(`${runner.executor} duty status could not be saved`);
		}
	}

	private identity(pid: number, runner: RunnerDuty) {
		return (this.deps.identity ?? laneProcessIdentity)(
			pid,
			runner.organization,
			homedir(),
		);
	}

	private log(line: string) {
		(this.deps.log ?? ((l) => supervisorLog(this.deps.env, l)))(
			`runners: ${line}`,
		);
	}
	private now() {
		return (this.deps.now ?? Date.now)();
	}
	private childPath(runner: RunnerDuty) {
		return join(
			configDir(this.deps.env),
			...RUNNER_RECORDS_DIR,
			`${runnerKey(runner)}.json`,
		);
	}

	/** What the supervisor believes is running, for `tedix supervise runners`. */
	status(): { key: string; executor: string; pid: number | null }[] {
		return [...this.running].map(([key, entry]) => ({
			key,
			executor: entry.runner.executor,
			pid: entry.pid,
		}));
	}

	/** Child exits are reported directly. Adopted and not-yet-adopted runners leave PID records. */
	waitingForUpdate(): boolean {
		return (
			[...this.running.values()].some((entry) => entry.child) ||
			hasRetainedRunners(this.deps.env)
		);
	}

	/** Refresh each enrolled organization independently. A failed read keeps its menu. */
	async refreshPolicies(read = readRunnerPolicy): Promise<void> {
		const scopes = new Map(
			readRunnerDuties(this.deps.env).map(({ organization, workspace }) => [
				JSON.stringify([workspace, organization]),
				{ organization, workspace },
			]),
		);
		await Promise.all(
			[...scopes].map(async ([key, scope]) => {
				const previous = this.policyCache.get(scope);
				try {
					const current = await this.policyCache.refresh(scope, () =>
						read(scope, this.deps.env),
					);
					this.policyErrors.delete(key);
					if (previous?.revision === current?.revision) return;
					this.log(
						`${scope.organization} runner menu: ${current?.revision ? `organization revision ${current.revision}` : "local enrollment"}`,
					);
				} catch (error) {
					const detail = String(error);
					if (this.policyErrors.get(key) !== detail)
						this.log(
							`${scope.organization} runner policy unavailable; keeping current menu: ${detail}`,
						);
					this.policyErrors.set(key, detail);
				}
			}),
		);
	}

	/** Starts missing dispatchers, notes exits, stops removed ones. */
	tick(): void {
		let runners: RunnerDuty[];
		try {
			runners = readRunnerDuties(this.deps.env);
			this.configError = undefined;
		} catch (error) {
			const message = (error as Error).message?.split("\n")[0] ?? "invalid";
			if (this.configError !== message)
				this.log(
					`${RUNNERS_FILE} not read, runners left as they are: ${message}`,
				);
			this.configError = message;
			return;
		}
		const onMenu = (runner: RunnerDuty) =>
			runnerOnMenu(runner, this.policyCache.get(runner));
		const wanted = new Map(
			runners
				.filter((runner) => runner.enabled && onMenu(runner))
				.map((runner) => [runnerKey(runner), runner]),
		);
		for (const runner of runners) {
			const log = runnerLogPath(this.deps.env, runner);
			capRunnerLog(log);
			capRunnerLog(`${log}.stdout`);
		}
		const enrolled = new Set(runners.map(runnerKey));
		for (const [key, entry] of this.running) {
			if (wanted.has(key)) continue;
			this.log(
				enrolled.has(key)
					? `${entry.runner.executor} no longer enabled for this machine; stopping`
					: `${entry.runner.executor} removed from ${RUNNERS_FILE}; stopping`,
			);
			this.stopOne(key, entry);
		}
		const now = this.now();
		if (this.checkedAt && now - this.checkedAt > CHECK_GAP_MS)
			this.awakeAt = now;
		this.checkedAt = now;
		for (const runner of runners.filter((row) => !row.enabled || !onMenu(row)))
			this.record(
				runner,
				{
					state: "stopped",
					retryAt: null,
					lastProblem: runner.enabled
						? "Excluded from organization runner menu"
						: RUNNER_DISABLED_PROBLEM,
				},
				now,
			);
		const logOwners = (this.deps.runnerLogOwners ?? runnerLogOwners)(
			[...wanted].flatMap(([key, runner]) =>
				this.running.has(key) ? [] : [runnerLogPath(this.deps.env, runner)],
			),
		);
		for (const [key, runner] of wanted) {
			const entry = this.running.get(key);
			if (
				runner.runnerMenuOverride &&
				!this.reported.has(`menu-override:${key}`)
			) {
				this.log(
					`${runner.organization} ${runner.executor}: runner menu machine override`,
				);
				this.reported.add(`menu-override:${key}`);
			}
			if (entry) {
				if (
					entry.child ||
					(entry.identity &&
						this.identity(entry.pid, runner) === entry.identity)
				) {
					if (this.restartIfHung(key, entry, now)) continue;
					this.noteVersion(key, entry);
					const admissionProblem = dispatcherAdmissionProblem(
						join(configDir(this.deps.env), "dispatchers", key),
						entry.pid,
					);
					this.record(
						runner,
						{
							state: "running",
							...(admissionProblem ||
							now - entry.startedAt >= RUNNER_SETTLED_AFTER_MS
								? { lastProblem: admissionProblem ?? null }
								: {}),
						},
						now,
					);
					continue;
				}
				// An adopted child ended; nobody told us, so note it here.
				this.running.delete(key);
				this.noteExit(key, runner, null, now);
			}
			if (!this.running.has(key)) {
				const logPath = runnerLogPath(this.deps.env, runner);
				if (!logOwners && existsSync(logPath)) {
					this.record(
						runner,
						{
							state: "waiting",
							lastProblem:
								"Could not check the runner log for earlier processes",
						},
						now,
					);
					continue;
				}
				if (this.reconcile(key, runner, now, logOwners?.get(logPath) ?? []))
					continue;
				const due = this.restartAt.get(key) ?? 0;
				if (due > now) {
					this.record(
						runner,
						{ state: "waiting", retryAt: new Date(due).toISOString() },
						now,
					);
					continue;
				}
				this.start(key, runner, now);
			}
		}
	}

	/** Logs, once per runner process, the CLI version it reports running. */
	private noteVersion(key: string, entry: Running) {
		if (entry.version) return;
		entry.version = dispatcherCliVersion(
			join(configDir(this.deps.env), "dispatchers", key),
			entry.pid,
		);
		if (entry.version)
			this.log(`runner ${entry.runner.executor} now on ${entry.version}`);
	}

	/** Adopt a current runner or wait for confirmed predecessors to exit. */
	private reconcile(
		key: string,
		runner: RunnerDuty,
		now: number,
		logPids: number[],
	): boolean {
		let retained: {
			pid?: number;
			startedAt?: number;
			identity?: string;
			stopRequestedAt?: number;
		} = {};
		try {
			retained = JSON.parse(readFileSync(this.childPath(runner), "utf8")) ?? {};
		} catch {
			/* No usable child record. */
		}
		const pending = this.retiring.get(key);
		const predecessors = new Map<number, string>();
		for (const [pid, previous] of pending ?? []) {
			if (this.identity(pid, runner) === previous.identity)
				predecessors.set(pid, previous.identity);
		}
		for (const pid of logPids) {
			if (predecessors.has(pid)) continue;
			if (!(this.deps.runnerProcess ?? runnerProcess)(pid)) continue;
			const identity = this.identity(pid, runner);
			if (identity) predecessors.set(pid, identity);
		}
		const pid = retained.pid;
		const startedAt = retained.startedAt;
		const liveRecord =
			pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && alive(pid);
		const identity = liveRecord ? this.identity(pid, runner) : undefined;
		const verified =
			liveRecord &&
			startedAt !== undefined &&
			Number.isFinite(startedAt) &&
			startedAt > 0 &&
			identity &&
			identity === retained.identity;
		if (verified) {
			const directory = join(configDir(this.deps.env), "dispatchers", key);
			if (
				!retained.stopRequestedAt &&
				!pending &&
				(predecessors.size === 0 ||
					(predecessors.size === 1 && predecessors.has(pid))) &&
				dispatcherCliVersion(directory, pid) === CLI_VERSION &&
				fileLockOwnerPid(join(directory, "lock")) === pid
			) {
				this.running.set(key, { runner, pid, startedAt, identity });
				this.record(
					runner,
					{
						state: "running",
						lastRunAt: new Date(startedAt).toISOString(),
						lastExecutor: runner.executor,
						retryAt: null,
					},
					now,
				);
				this.log(`${runner.executor} adopted (pid ${pid})`);
				return true;
			}
			predecessors.set(pid, identity);
		}
		const retiring = new Map<number, { identity: string; since: number }>();
		for (const [pid, identity] of predecessors) {
			const previous = pending?.get(pid);
			const stopRequestedAt =
				verified && pid === retained.pid ? retained.stopRequestedAt : undefined;
			const since =
				previous?.identity === identity
					? previous.since
					: stopRequestedAt !== undefined &&
						  Number.isFinite(stopRequestedAt) &&
						  stopRequestedAt <= now
						? stopRequestedAt
						: undefined;
			retiring.set(pid, { identity, since: since ?? now });
			if (since === undefined) {
				this.log(`${runner.executor} stopping earlier runner pid ${pid}`);
				this.signal(pid, "SIGTERM");
			} else if (
				now - since >=
				RUNNER_STOP_DRAIN_MS + RUNNER_PREDECESSOR_GRACE_MS
			) {
				this.log(
					`${runner.executor} earlier runner pid ${pid} did not exit; sending SIGKILL`,
				);
				this.signal(pid, "SIGKILL");
			}
		}
		if (retiring.size) {
			this.retiring.set(key, retiring);
			this.record(
				runner,
				{
					state: "waiting",
					lastProblem: "Waiting for earlier runner processes to exit",
				},
				now,
			);
			return true;
		}
		this.retiring.delete(key);
		if (liveRecord) {
			this.record(
				runner,
				{
					state: "unknown",
					lastProblem:
						"A retained process is alive but its identity could not be verified; waiting for it to exit",
				},
				now,
			);
			return true;
		}
		return false;
	}

	private signal(pid: number, signal: NodeJS.Signals) {
		try {
			(this.deps.signalRunner ?? process.kill)(pid, signal);
			return true;
		} catch {
			/* The process may have exited after its identity was checked. */
			return false;
		}
	}

	private start(key: string, runner: RunnerDuty, now: number): void {
		const [command, prefix] = (this.deps.program ?? selfCommand)();
		const log = runnerLogPath(this.deps.env, runner);
		let child: RunnerChild;
		try {
			child = (this.deps.spawn ?? spawnRunner)(
				command,
				[...prefix, ...runnerServeArgs(runner)],
				{
					cwd: homedir(),
					env: laneChildEnv(this.deps.env),
					log,
					stdoutLog: `${log}.stdout`,
				},
			);
		} catch (error) {
			this.noteExit(key, runner, null, now);
			this.log(
				`${runner.executor} could not start: ${(error as Error).message?.slice(0, 200)}`,
			);
			return;
		}
		if (!child.pid) {
			this.noteExit(key, runner, null, now);
			this.log(`${runner.executor} could not start: no pid`);
			return;
		}
		const entry: Running = {
			runner,
			pid: child.pid,
			startedAt: now,
			child,
			identity: this.identity(child.pid, runner),
		};
		this.running.set(key, entry);
		this.writeChildRecord(entry);
		this.log(`${runner.executor} started (pid ${child.pid})`);
		this.record(
			runner,
			{
				state: "running",
				lastRunAt: new Date(now).toISOString(),
				lastExecutor: runner.executor,
				retryAt: null,
			},
			now,
		);
		child.onExit((code, signal) => {
			if (this.running.get(key) !== entry) return;
			this.running.delete(key);
			rmSync(this.childPath(runner), { force: true });
			const at = this.now();
			// A runner that asks again right after starting is not on the
			// installed version; the ordinary backoff stops that loop.
			if (
				code === RUNNER_UPDATE_EXIT_CODE &&
				at - entry.startedAt >= RUNNER_SETTLED_AFTER_MS
			) {
				this.log(`${runner.executor} exited for a planned restart`);
				this.record(runner, { state: "waiting", retryAt: null }, at);
				return;
			}
			this.noteExit(key, runner, code, at, signal);
		});
	}

	/**
	 * True while the runner waits for an earlier runner to exit: it has not
	 * missed a pass, it has not been allowed to make one. An earlier runner
	 * still alive past its drain time is hung, so it is the one killed;
	 * restarting the waiting runner would only make the next one wait too.
	 */
	private waitingForPredecessor(
		directory: string,
		entry: Running,
		now: number,
	): boolean {
		const blockers =
			readRunnerLockWait(directory, entry.pid)?.waiting.filter((row) =>
				alive(row.pid),
			) ?? [];
		for (const { pid, since } of blockers) {
			if (now - since <= RUNNER_STOP_DRAIN_MS + RUNNER_PREDECESSOR_GRACE_MS)
				continue;
			const tag = `${entry.pid}:${pid}`;
			if (!(this.deps.runnerProcess ?? runnerProcess)(pid)) {
				if (!this.reported.has(tag))
					this.log(
						`${entry.runner.executor} (pid ${entry.pid}) waits for pid ${pid}, which is not a runner; left alone`,
					);
				this.reported.add(tag);
				continue;
			}
			this.log(
				`${entry.runner.executor} (pid ${entry.pid}) has waited ${Math.round((now - since) / 1000)}s for the earlier runner pid ${pid}, past its ${RUNNER_STOP_DRAIN_MS / 1000}s drain time; killing pid ${pid}`,
			);
			if (this.deps.kill) this.deps.kill(pid);
			else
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
		return blockers.length > 0;
	}

	/** Ask once and keep tracking the runner until it exits, as for a CLI update. */
	private restartIfHung(key: string, entry: Running, now: number): boolean {
		if (entry.restartRequested) return true;
		const directory = join(configDir(this.deps.env), "dispatchers", key);
		if (this.waitingForPredecessor(directory, entry, now)) return false;
		const cutoff = now - RUNNER_PASS_GRACE_MS;
		if (Math.max(entry.startedAt, this.awakeAt) >= cutoff) return false;
		const due = dispatcherNextCheckAt(directory, entry.pid);
		if (due !== undefined && due >= cutoff) return false;
		try {
			for (const file of ["dispatcher.log", RUN_HEARTBEAT_FILE]) {
				const activity = statSync(join(directory, file), {
					throwIfNoEntry: false,
				});
				if (activity && activity.mtimeMs >= cutoff) return false;
			}
		} catch {
			// A file access error cannot establish that the runner is silent.
			return false;
		}

		const signal = dispatcherRestartSignal(directory, entry.pid);
		if (!this.signal(entry.pid, signal)) return false;
		entry.restartRequested = true;
		const reason = `${entry.runner.executor} (pid ${entry.pid}) overdue with no recent dispatcher log writes or run heartbeats; requested restart (${signal})`;
		this.log(reason);
		this.record(entry.runner, { lastProblem: reason }, now);
		return true;
	}

	private noteExit(
		key: string,
		runner: RunnerDuty,
		code: number | null,
		now: number,
		signal: NodeJS.Signals | null = null,
	) {
		const recent = (this.exits.get(key) ?? []).filter(
			(at) => now - at < EXIT_WINDOW_MS,
		);
		recent.push(now);
		this.exits.set(key, recent);
		const delay = Math.min(
			RUNNER_RESTART_BASE_MS * 2 ** (recent.length - 1),
			RUNNER_RESTART_MAX_MS,
		);
		this.restartAt.set(key, now + delay);
		this.record(
			runner,
			{
				state: "waiting",
				lastExitAt: new Date(now).toISOString(),
				lastExitCode: code,
				exits: recent,
				retryAt: new Date(now + delay).toISOString(),
				lastExitStderr: signal
					? lastRunnerErrorLine(runnerLogPath(this.deps.env, runner))
					: null,
				lastProblem: signal
					? `Runner stopped by ${signal}`
					: code === null
						? "Runner exited; exit code unavailable"
						: `Runner exited with code ${code}`,
			},
			now,
		);
		this.log(
			`${runner.executor} exited (${signal ?? (code === null ? "no exit code" : `code ${code}`)}); restart in ${Math.round(delay / 1000)}s`,
		);
	}

	private writeChildRecord(entry: Running, stopRequestedAt?: number) {
		const path = this.childPath(entry.runner);
		try {
			mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
			writeFileSync(
				`${path}.tmp`,
				JSON.stringify({
					pid: entry.pid,
					startedAt: entry.startedAt,
					identity: entry.identity,
					stopRequestedAt,
				}),
				{ mode: 0o600 },
			);
			renameSync(`${path}.tmp`, path);
		} catch {
			/* The inherited log still identifies the lane if the record is lost. */
		}
	}

	private stopOne(key: string, entry: Running) {
		this.running.delete(key);
		this.writeChildRecord(entry, this.now());
		if (entry.child) entry.child.stop("SIGTERM");
		else if (
			entry.identity &&
			this.identity(entry.pid, entry.runner) === entry.identity
		) {
			this.signal(entry.pid, "SIGTERM");
		}
		this.record(entry.runner, {
			state: "unknown",
			lastProblem: "Stop requested; active Work may still be draining",
		});
	}

	/** Stops every dispatcher this supervisor runs; called when the supervisor exits. */
	stop(): void {
		for (const [key, entry] of [...this.running]) {
			this.log(`${entry.runner.executor} stopping with the supervisor`);
			this.stopOne(key, entry);
		}
	}
}
