import { alive } from "./process-alive";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	readRunnerPolicy,
	runnerOnMenu,
	RunnerPolicyCache,
} from "./runner-policy-client";
import { saveComputerLimits } from "./computer-limits";
import { laneChildEnv } from "./lane-child-env";
import { selfCommand } from "./shared";
import { configDir, supervisorLog } from "./supervise-runtime";
import { RunnerPredecessors } from "./supervise-runner-drain";
import {
	isPlannedRunnerRestart,
	runnerRestartBackoff,
	RUNNER_SETTLED_AFTER_MS,
} from "./supervise-runner-restart";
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
	readRunnerDuties,
	readRunnerChildRecord,
	runnerChildRecordPath,
	RUNNERS_FILE,
	writeRunnerChildRecord,
} from "./supervise-runner-records";
import { hasRetainedRunners } from "./supervise-runner-retention";
import {
	runnerKey,
	runnerTag,
	type RunnerDuty,
} from "./supervise-runner-schema";
import {
	capRunnerLog,
	lastRunnerErrorLine,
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
import { processCpuMs, runnerLogWrittenAt } from "./supervise-runner-lifecycle";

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

/** How long an overdue runner must also be silent before we request a restart. */
const RUNNER_PASS_GRACE_MS = 3.5 * 60_000;

/**
 * A runner that wrote nothing at all for this long, its ten-second pulse
 * included, has a process that stands still. Runs can go on meanwhile, so
 * their heartbeats say nothing about it.
 */
const RUNNER_FROZEN_MS = 4 * 60_000;
/** How long such a runner is then watched for processor use before it is stopped. */
const RUNNER_FROZEN_WATCH_MS = 60_000;
/** A runner busy with its own work uses far more than this in that time. */
const RUNNER_FROZEN_CPU_MS = 2_000;

/** A longer gap between checks means this machine slept; passes restart from waking. */
const CHECK_GAP_MS = 90_000;

interface Running {
	runner: RunnerDuty;
	pid: number;
	startedAt: number;
	identity?: string;
	/** The CLI version the runner reported, once logged. */
	version?: string;
	restartRequested?: boolean;
	/** A log that stands still: since when, and the processor time used when first seen. */
	still?: { since: number; seenAt: number; cpuMs: number };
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
	/** When a runner last wrote to its log; tests replace the file read. */
	logWrittenAt?: (directory: string) => number | undefined;
	/** Processor time a process has used; tests replace `ps`. */
	cpuMs?: (pid: number) => number | undefined;
}

/** Keeps the configured dispatchers running; one instance per supervisor. */
export class RunnerDuties {
	private readonly running = new Map<string, Running>();
	private readonly predecessors: RunnerPredecessors;
	/** Runners told to stop whose process may still be draining, until it exits. */
	private stopping: Running[] = [];
	private readonly exits = new Map<string, number[]>();
	private readonly restartAt = new Map<string, number>();
	private configError: string | undefined;
	private readonly policyCache = new RunnerPolicyCache();
	private readonly policyChecks = new Map<
		string,
		SupervisorDutyStatus["policyCheck"]
	>();
	private readonly policyErrors = new Map<string, string>();
	private readonly reportedMenuOverrides = new Set<string>();
	/** A runner is between its old and new process: check again in seconds. */
	private replacing = false;
	private checkedAt = 0;
	private awakeAt = 0;
	/** Why a runner was stopped for standing still, until its exit is recorded. */
	private readonly frozen = new Map<string, string>();

	constructor(private readonly deps: RunnerDutiesDeps) {
		this.predecessors = new RunnerPredecessors({
			env: deps.env,
			identity: (pid, runner) => this.identity(pid, runner),
			runnerProcess: deps.runnerProcess ?? runnerProcess,
			signal: (pid, signal) => this.signal(pid, signal),
			kill: deps.kill ?? killRunner,
			log: (line) => this.log(line),
		});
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
			this.log(`${runnerTag(runner)} duty status could not be saved`);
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
		this.log(`${runnerTag(entry.runner, entry.pid)} exited after stop request`);
	}

	private reportedVersion(key: string, pid: number) {
		return dispatcherCliVersion(
			join(configDir(this.deps.env), "dispatchers", key),
			pid,
		);
	}

	/**
	 * Whether a runner has yet to move to the `installed` CLI. The next
	 * supervisor adopts one that already reports that version, so only the
	 * others hold up its start. Child exits are reported directly; adopted and
	 * not-yet-adopted runners leave PID records.
	 */
	waitingForUpdate(installed?: string): boolean {
		const behind = (key: string, pid: number) =>
			!installed || this.reportedVersion(key, pid) !== installed;
		return (
			[...this.running].some(
				([key, entry]) => entry.child && behind(key, entry.pid),
			) || hasRetainedRunners(this.deps.env, behind)
		);
	}

	/** Refresh only menus that can affect an enabled runner. A failed read keeps its menu. */
	async refreshPolicies(read = readRunnerPolicy): Promise<void> {
		const scopes = new Map(
			readRunnerDuties(this.deps.env)
				.filter((row) => row.enabled && !row.runnerMenuOverride)
				.map(({ organization, workspace }) => [
					JSON.stringify([workspace, organization]),
					{ organization, workspace },
				]),
		);
		await Promise.all(
			[...scopes].map(async ([key, scope]) => {
				const previous = this.policyCache.get(scope);
				this.policyChecks.delete(key);
				const checkedAt = new Date(this.now()).toISOString();
				try {
					const current = await this.policyCache.refresh(scope, async () => {
						const result = await read(scope, this.deps.env);
						if (result?.revision)
							this.policyChecks.set(key, {
								revision: result.revision,
								checkedAt,
							});
						return result;
					});
					this.policyErrors.delete(key);
					if (current) saveComputerLimits(scope, current.policy.computerLimits);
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

	/**
	 * Whether a runner left since the last check, or a replacement is still
	 * open. A stopped runner exits within seconds, and its runs wait for the
	 * next one to renew them, so the replacement does not wait for the regular
	 * check. Nobody reports the exit of an adopted runner.
	 */
	replacementDue(): boolean {
		return (
			this.replacing ||
			[...this.running.values()].some(
				(entry) => !entry.child && !alive(entry.pid),
			)
		);
	}

	/**
	 * Starts missing dispatchers, notes exits, stops removed ones. `installed`
	 * is the CLI version on disk once it is newer than this supervisor.
	 */
	tick(installed?: string): void {
		this.replacing = false;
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
					? `${runnerTag(entry.runner, entry.pid)} no longer enabled for this machine; stopping`
					: `${runnerTag(entry.runner, entry.pid)} removed from ${RUNNERS_FILE}; stopping`,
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
			if (runner.runnerMenuOverride && !this.reportedMenuOverrides.has(key)) {
				this.log(
					`${runner.organization} ${runnerTag(runner)}: runner menu machine override`,
				);
				this.reportedMenuOverrides.add(key);
			}
			if (entry) {
				if (
					entry.child ||
					(entry.identity &&
						this.identity(entry.pid, runner) === entry.identity)
				) {
					this.recordIdentity(entry);
					if (this.stopIfFrozen(key, entry, now)) continue;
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
							policyCheck: this.policyChecks.get(
								JSON.stringify([runner.workspace, runner.organization]),
							),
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
				if (this.leftForUpdate(key, entry, installed, now)) {
					this.notePlannedExit(entry, now);
					continue;
				}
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
		entry.version = this.reportedVersion(key, entry.pid);
		if (entry.version)
			this.log(
				`runner ${runnerTag(entry.runner, entry.pid)} now on ${entry.version}`,
			);
	}

	/** An adopted runner's exit code is unknown; one that ran an older CLI left for the installed one. */
	private leftForUpdate(
		key: string,
		entry: Running,
		installed: string | undefined,
		now: number,
	) {
		const version = this.reportedVersion(key, entry.pid);
		return (
			installed !== undefined &&
			version !== undefined &&
			version !== installed &&
			now - entry.startedAt >= RUNNER_SETTLED_AFTER_MS
		);
	}

	private notePlannedExit(entry: Running, at: number) {
		this.log(
			`${runnerTag(entry.runner, entry.pid)} exited for a planned restart`,
		);
		this.record(entry.runner, { state: "waiting", retryAt: null }, at);
		this.replacing = true;
	}

	/** The read right after a start can fail on a busy machine. Without it the next supervisor stops this runner instead of adopting it. */
	private recordIdentity(entry: Running) {
		if (entry.identity) return;
		entry.identity = this.identity(entry.pid, entry.runner);
		if (entry.identity) this.writeChildRecord(entry);
	}

	/** Adopt a current runner or wait for confirmed predecessors to exit. */
	private reconcile(
		key: string,
		runner: RunnerDuty,
		now: number,
		logPids: number[],
	): boolean {
		const result = this.predecessors.reconcile(runner, now, logPids);
		if (!result) return false;
		if (result.state === "adopted") {
			const { pid, startedAt, identity } = result;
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
			this.log(`${runnerTag(runner, pid)} adopted`);
		} else {
			if (result.state === "waiting") this.replacing = true;
			this.record(runner, result, now);
		}
		return true;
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
				`${runnerTag(runner)} could not start: ${(error as Error).message?.slice(0, 200)}`,
			);
			return;
		}
		if (!child.pid) {
			this.noteExit(key, runner, null, now);
			this.log(`${runnerTag(runner)} could not start: no pid`);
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
		this.log(`${runnerTag(runner, child.pid)} started`);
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
			if (isPlannedRunnerRestart(code, at - entry.startedAt)) {
				this.notePlannedExit(entry, at);
				return;
			}
			this.noteExit(key, runner, code, at, signal, entry.pid);
		});
	}

	/**
	 * Stops a runner whose process stands still: nothing written for minutes,
	 * not even its pulse, and no processor time used while watched. Such a
	 * process waits on something outside it, such as a macOS permission
	 * question nobody sees, and cannot act on a request to restart. Only the
	 * runner is stopped; its runs go on and the next runner takes them over.
	 * Time the computer slept does not count.
	 */
	private stopIfFrozen(key: string, entry: Running, now: number): boolean {
		const directory = join(configDir(this.deps.env), "dispatchers", key);
		const written = (this.deps.logWrittenAt ?? runnerLogWrittenAt)(directory);
		const since = Math.max(written ?? 0, entry.startedAt, this.awakeAt);
		if (
			now - since < RUNNER_FROZEN_MS ||
			this.predecessors.waitingForLock(directory, entry.runner, entry.pid, now)
		) {
			entry.still = undefined;
			return false;
		}
		const cpuMs = (this.deps.cpuMs ?? processCpuMs)(entry.pid);
		if (cpuMs === undefined) return false;
		if (entry.still?.since !== since) {
			entry.still = { since, seenAt: now, cpuMs };
			return false;
		}
		if (now - entry.still.seenAt < RUNNER_FROZEN_WATCH_MS) return false;
		if (cpuMs - entry.still.cpuMs > RUNNER_FROZEN_CPU_MS) {
			// Busy with its own work: keep watching from here.
			entry.still = { since, seenAt: now, cpuMs };
			return false;
		}
		if (!this.signal(entry.pid, "SIGKILL")) return false;
		const minutes = Math.round((now - since) / 60_000);
		const reason = `Runner stood still for ${minutes} minutes and was restarted. It wrote nothing and used no processor time, so it was waiting on something outside Tedix, such as a macOS question about access to a folder. Its runs were kept.`;
		this.frozen.set(key, reason);
		entry.still = undefined;
		this.log(
			`${runnerTag(entry.runner, entry.pid)} stood still for ${minutes} minutes with no processor use; stopped it so it restarts`,
		);
		this.record(entry.runner, { lastProblem: reason }, now);
		return true;
	}

	/** Ask once and keep tracking the runner until it exits, as for a CLI update. */
	private restartIfHung(key: string, entry: Running, now: number): boolean {
		if (entry.restartRequested) return true;
		const directory = join(configDir(this.deps.env), "dispatchers", key);
		if (
			this.predecessors.waitingForLock(directory, entry.runner, entry.pid, now)
		)
			return false;
		const cutoff = now - RUNNER_PASS_GRACE_MS;
		if (Math.max(entry.startedAt, this.awakeAt) >= cutoff) return false;
		const due = dispatcherNextCheckAt(directory, entry.pid);
		if (due !== undefined && due >= cutoff) return false;
		if (!runnerSilentSince(directory, cutoff)) return false;

		const signal = dispatcherRestartSignal(directory, entry.pid);
		if (!this.signal(entry.pid, signal)) return false;
		entry.restartRequested = true;
		const reason = `${runnerTag(entry.runner, entry.pid)} overdue with no recent dispatcher log writes or run heartbeats; requested restart (${signal})`;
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
		const { exits, delay } = runnerRestartBackoff(
			this.exits.get(key) ?? [],
			now,
		);
		this.exits.set(key, exits);
		this.restartAt.set(key, now + delay);
		const frozen = this.frozen.get(key);
		this.frozen.delete(key);
		this.record(
			runner,
			{
				state: "waiting",
				lastExitAt: new Date(now).toISOString(),
				lastExitCode: code,
				exits,
				retryAt: new Date(now + delay).toISOString(),
				lastExitStderr: signal
					? lastRunnerErrorLine(runnerLogPath(this.deps.env, runner))
					: null,
				lastProblem: frozen
					? `${frozen} ${exits.length > 1 ? `This is time ${exits.length} in an hour; the next start waits ${Math.round(delay / 1000)} seconds.` : ""}`.trim()
					: signal
						? `Runner stopped by ${signal}`
						: code === null
							? "Runner exited; exit code unavailable"
							: `Runner exited with code ${code}`,
			},
			now,
		);
		this.log(
			`${runnerTag(runner, pid)} exited (${signal ?? (code === null ? "no exit code" : `code ${code}`)}); restart in ${Math.round(delay / 1000)}s`,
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

	/** Stops tracked dispatchers and drains verified dispatchers left by a previous supervisor. */
	pause(): void {
		this.stop();
		this.pruneStopping();
		const logs = readRunnerDuties(this.deps.env).map((runner) => ({
			runner,
			path: runnerLogPath(this.deps.env, runner),
		}));
		const owners = (this.deps.runnerLogOwners ?? runnerLogOwners)(
			logs.map(({ path }) => path),
		);
		const now = this.now();
		for (const { runner, path } of logs)
			this.predecessors.reconcile(runner, now, owners?.get(path) ?? [], {
				adopt: false,
			});
	}

	/** Stops every dispatcher this supervisor runs; called when the supervisor exits. */
	stop(): void {
		for (const [key, entry] of [...this.running]) {
			this.log(
				`${runnerTag(entry.runner, entry.pid)} stopping with the supervisor`,
			);
			this.stopOne(key, entry);
		}
	}
}
