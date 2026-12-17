import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	readRunnerPolicy,
	runnerOnMenu,
	RunnerPolicyCache,
} from "./runner-policy-client";
import { laneChildEnv } from "./lane-child-env";
import { fileLockOwnerPid } from "./local-file-lock";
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
} from "./dispatcher-health-source";
import {
	hasRetainedRunners,
	readRunnerDuties,
	readRunnerChildRecord,
	runnerChildRecordPath,
	RUNNERS_FILE,
	runnerKey,
	type RunnerDuty,
	writeRunnerChildRecord,
} from "./supervise-runner-records";
import {
	capRunnerLog,
	lastRunnerErrorLine,
	readRunnerLockWait,
	killRunner,
	runnerLogOwners,
	runnerLogPath,
	runnerProcess,
	runnerServeArgs,
	runnerSilentSince,
	spawnRunner,
	type RunnerChild,
	type SpawnRunner,
} from "./supervise-runner-process";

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
 * The replacement runner waits on the executor's lock meanwhile, so an
 * unbounded drain once froze the lane for a whole model turn (61 minutes).
 */
export const RUNNER_STOP_DRAIN_MS = 10_000;
/** A stopping runner still alive this long after its drain time is hung. */
export const RUNNER_PREDECESSOR_GRACE_MS = 30_000;

/** A longer gap between checks means this machine slept; passes restart from waking. */
const CHECK_GAP_MS = 90_000;
/** Exits older than this no longer lengthen the backoff. */
export const EXIT_WINDOW_MS = 60 * 60_000;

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
	/** Runners told to stop whose process may still be draining, until it exits. */
	private stopping: Running[] = [];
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
			this.log(`${this.tag(runner)} duty status could not be saved`);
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

	/** What the supervisor believes is running or still stopping. */
	status(): {
		key: string;
		executor: string;
		pid: number | null;
		state: "running" | "stopping";
	}[] {
		this.pruneStopping();
		return [
			...[...this.running].map(([key, entry]) => ({
				key,
				executor: entry.runner.executor,
				pid: entry.pid,
				state: "running" as const,
			})),
			...this.stopping.map((entry) => ({
				key: runnerKey(entry.runner),
				executor: entry.runner.executor,
				pid: entry.pid,
				state: "stopping" as const,
			})),
		];
	}

	/** Drops adopted stopping runners whose process has exited; children report their own exit. */
	private pruneStopping() {
		this.stopping = this.stopping.filter((entry) => {
			if (
				entry.child ||
				(alive(entry.pid) &&
					entry.identity &&
					this.identity(entry.pid, entry.runner) === entry.identity)
			)
				return true;
			this.forgetStopped(entry);
			return false;
		});
	}

	private forgetStopped(entry: Running) {
		if (readRunnerChildRecord(this.deps.env, entry.runner).pid === entry.pid)
			rmSync(runnerChildRecordPath(this.deps.env, entry.runner), {
				force: true,
			});
		this.log(`${this.tag(entry.runner, entry.pid)} exited after stop request`);
	}

	/** Names a runner in a log line: executor, key and, when known, pid. */
	private tag(runner: RunnerDuty, pid?: number) {
		return `${runner.executor} ${runnerKey(runner)}${pid ? ` pid ${pid}` : ""}`;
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
		this.pruneStopping();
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
					? `${this.tag(entry.runner, entry.pid)} no longer enabled for this machine; stopping`
					: `${this.tag(entry.runner, entry.pid)} removed from ${RUNNERS_FILE}; stopping`,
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
					`${runner.organization} ${this.tag(runner)}: runner menu machine override`,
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
			this.log(
				`runner ${this.tag(entry.runner, entry.pid)} now on ${entry.version}`,
			);
	}

	/** Adopt a current runner or wait for confirmed predecessors to exit. */
	private reconcile(
		key: string,
		runner: RunnerDuty,
		now: number,
		logPids: number[],
	): boolean {
		const retained = readRunnerChildRecord(this.deps.env, runner);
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
				this.log(`${this.tag(runner, pid)} adopted`);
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
				this.log(`${this.tag(runner, pid)} stopping earlier runner`);
				this.signal(pid, "SIGTERM");
			} else if (
				now - since >=
				RUNNER_STOP_DRAIN_MS + RUNNER_PREDECESSOR_GRACE_MS
			) {
				this.log(
					`${this.tag(runner, pid)} earlier runner did not exit; sending SIGKILL`,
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
				`${this.tag(runner)} could not start: ${(error as Error).message?.slice(0, 200)}`,
			);
			return;
		}
		if (!child.pid) {
			this.noteExit(key, runner, null, now);
			this.log(`${this.tag(runner)} could not start: no pid`);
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
		this.log(`${this.tag(runner, child.pid)} started`);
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
			if (this.stopping.includes(entry)) {
				this.stopping = this.stopping.filter((row) => row !== entry);
				this.forgetStopped(entry);
				return;
			}
			if (this.running.get(key) !== entry) return;
			this.running.delete(key);
			rmSync(runnerChildRecordPath(this.deps.env, runner), { force: true });
			const at = this.now();
			// A runner that asks again right after starting is not on the
			// installed version; the ordinary backoff stops that loop.
			if (
				code === RUNNER_UPDATE_EXIT_CODE &&
				at - entry.startedAt >= RUNNER_SETTLED_AFTER_MS
			) {
				this.log(`${this.tag(runner, entry.pid)} exited for a planned restart`);
				this.record(runner, { state: "waiting", retryAt: null }, at);
				return;
			}
			this.noteExit(key, runner, code, at, signal, entry.pid);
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
						`${this.tag(entry.runner, entry.pid)} waits for pid ${pid}, which is not a runner; left alone`,
					);
				this.reported.add(tag);
				continue;
			}
			this.log(
				`${this.tag(entry.runner, entry.pid)} has waited ${Math.round((now - since) / 1000)}s for the earlier runner pid ${pid}, past its ${RUNNER_STOP_DRAIN_MS / 1000}s drain time; killing pid ${pid}`,
			);
			(this.deps.kill ?? killRunner)(pid);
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
		if (!runnerSilentSince(directory, cutoff)) return false;

		const signal = dispatcherRestartSignal(directory, entry.pid);
		if (!this.signal(entry.pid, signal)) return false;
		entry.restartRequested = true;
		const reason = `${this.tag(entry.runner, entry.pid)} overdue with no recent dispatcher log writes or run heartbeats; requested restart (${signal})`;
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
		pid?: number,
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
			`${this.tag(runner, pid)} exited (${signal ?? (code === null ? "no exit code" : `code ${code}`)}); restart in ${Math.round(delay / 1000)}s`,
		);
	}

	private writeChildRecord(entry: Running, stopRequestedAt?: number) {
		writeRunnerChildRecord(this.deps.env, entry.runner, {
			pid: entry.pid,
			startedAt: entry.startedAt,
			identity: entry.identity,
			stopRequestedAt,
		});
	}

	private stopOne(key: string, entry: Running) {
		this.running.delete(key);
		this.stopping.push(entry);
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
			this.log(
				`${this.tag(entry.runner, entry.pid)} stopping with the supervisor`,
			);
			this.stopOne(key, entry);
		}
	}
}
