import { parseServeOptions, type ServeOptions } from "./lane-serve-options";
import { appendFileSync, mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	dispatchRequestsDirectory,
	serveDispatchRequests,
} from "./lane-dispatch-wake";
import { policyExecutors, readRoutingPolicy } from "./lane-routing";
import { beginFileLock } from "./local-file-lock";
import {
	enrolledRunnerKey,
	readRunnerDuties,
	runnerKey,
} from "./supervise-runner-records";
import {
	readRunnerLockWait,
	writeRunnerLockWait,
} from "./supervise-runner-process";
import { RUNNER_STOP_DRAIN_MS } from "./supervise-runner-drain";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";
import { supervisorLog } from "./supervise-drivers";
import { serveMachineTools } from "./lane-machine-tools";
import { CLI_VERSION } from "./shared";
import { installLaneService } from "./lane-service";
import { recordDispatcherNextCheck } from "./dispatcher-health-record";
import { writeDispatcherHealthSource } from "./dispatcher-health-source";
import { type RunnerDeps } from "./runner-deps";
import type { RunMaintenance } from "./lane-run-maintenance";
import type { RunnerLeases } from "./runner-leases";
import type { RunnerLog } from "./runner-log";

type LifecycleHost = {
	running: ReadonlyMap<string, Promise<void>>;
	settlements: ReadonlyMap<string, Promise<void>>;
	leases: Pick<RunnerLeases, "bridgeLeftLeases" | "hasBridges" | "stopBridges">;
	options: Pick<ServeOptions, "executor" | "scope">;
	log: RunnerLog["log"];
	deps: Pick<RunnerDeps, "gatewayCooldownUntil">;
	identityReads: ReadonlySet<Promise<void>>;
	maintenance: Pick<RunMaintenance, "keys" | "pending">;
};

/** Spreads dispatchers that wake on the same cooldown end. */
const COOLDOWN_WAKE_JITTER_MS = 5_000;

/** Leave time for the bounded stop and supervisor restart within five minutes. */
const RESTART_GRACE_MS = 4 * 60_000;
export function createLaneServeLifecycle(host: LifecycleHost) {
	let stopping = false;
	let restartDeadline: number | undefined;

	const stop = () => {
		stopping = true;
		host.leases.stopBridges();
	};

	function admissionClosed() {
		return stopping || restartDeadline !== undefined;
	}

	function hasActiveRuns() {
		return (
			host.running.size > 0 ||
			host.leases.hasBridges ||
			host.settlements.size > 0
		);
	}

	/** Keep leases and settlement running, but leave new starts for the replacement. */
	function canRestart(
		version: string | undefined,
		requested: boolean,
	): boolean {
		if (!version && !requested) {
			restartDeadline = undefined;
			return false;
		}
		const now = performance.now();
		// A superseding release shares the deadline of the first one detected.
		if (restartDeadline === undefined) {
			restartDeadline = now + RESTART_GRACE_MS;
			// A second update can arrive before the first recovery pass.
			// Keep renewing inherited Attempts while the supervisor waits.
			if (!host.leases.hasBridges) void host.leases.bridgeLeftLeases();
			if (hasActiveRuns()) {
				const reason = version ? `CLI ${version}` : "a requested restart";
				const message = `${host.options.executor} (pid ${process.pid}) paused new starts for ${reason}, waiting up to four minutes for active runs`;
				host.log(
					version ? "cli-update-wait" : "restart-wait",
					undefined,
					message,
				);
				supervisorLog(
					process.env,
					`${version ? "update" : "restart"}: ${message}`,
				);
			}
		}
		return !hasActiveRuns() || now >= restartDeadline;
	}

	function cooldownUntil() {
		const scope = host.options.scope;
		const at = scope.indexOf("--workspace");
		return host.deps.gatewayCooldownUntil(at < 0 ? undefined : scope[at + 1]);
	}

	/** How long the serve loop waits before its next tick. */
	function nextTickDelayMs(now = Date.now()) {
		if (restartDeadline !== undefined)
			return Math.max(0, Math.min(30_000, restartDeadline - performance.now()));
		const remaining = cooldownUntil() - now;
		return remaining > 30_000
			? remaining + Math.round(Math.random() * COOLDOWN_WAKE_JITTER_MS)
			: 30_000;
	}

	/**
	 * Waits for in-flight work, at most `deadlineMs`. Returns false when work was
	 * still running at the deadline: its detached lane processes keep running and
	 * the next runner recovers them as orphans, so a stop never holds this
	 * executor's lock for a whole model turn.
	 */
	async function drain(
		deadlineMs = Number.POSITIVE_INFINITY,
	): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<false>((done) => {
			if (Number.isFinite(deadlineMs))
				timer = setTimeout(() => done(false), deadlineMs);
		});
		try {
			return await Promise.race([
				(async () => {
					await Promise.all(host.running.values());
					await Promise.all(host.identityReads);
					await Promise.all(host.maintenance.pending());
					return true as const;
				})(),
				deadline,
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Work items still in flight, for the stop message. */
	function inFlight(): string[] {
		return [...host.running.keys(), ...host.maintenance.keys()];
	}
	return {
		stop,
		get admissionClosed() {
			return admissionClosed();
		},
		get hasActiveRuns() {
			return hasActiveRuns();
		},
		canRestart,
		cooldownUntil,
		nextTickDelayMs,
		drain,
		inFlight,
		get stopping() {
			return stopping;
		},
	};
}

/** True when the supervisor's runner list has this runner enabled, so it is started again after it exits. */
function supervised(key: string): boolean {
	try {
		return readRunnerDuties(process.env).some(
			(duty) => duty.enabled && runnerKey(duty) === key,
		);
	} catch {
		return false;
	}
}

type ServeRunner = {
	stop(): void;
	canRestart(version: string | undefined, requested: boolean): boolean;
	readonly hasActiveRuns: boolean;
	reportThroughput(signal: AbortSignal): void;
	startRequested(workItemId: string): Promise<boolean>;
	tick(): Promise<void>;
	nextTickDelayMs(): number;
	drain(deadlineMs?: number): Promise<boolean>;
	inFlight(): string[];
};

export async function runServeLifecycle(
	Runner: new (
		options: ServeOptions,
		directory: string,
		deps?: Partial<RunnerDeps>,
	) => ServeRunner,
	args: string[],
	installedVersion: () => string | undefined | Promise<string | undefined>,
	deps?: Partial<RunnerDeps>,
): Promise<number> {
	const options = parseServeOptions(args);
	const routingPolicy = readRoutingPolicy(options.routingConfig);
	if (options.install) return installLaneService(options);
	if (options.machineToolsOnly)
		return serveMachineTools(options, installedVersion);
	const org = options.scope[options.scope.indexOf("--organization") + 1]!;
	const workspace = options.scope[options.scope.indexOf("--workspace") + 1]!;
	// An any-local runner limited to a project or a repo serves only that slice
	// of Work; it keys, locks and reports under its scope so it runs beside the
	// per-executor runners instead of waiting to replace them.
	const scoped =
		options.executor === "any-local" &&
		(options.project !== undefined || options.repoSpecified === true);
	const lane = {
		organization: org,
		executor: options.executor,
		project: options.project,
		repo: scoped ? options.repo : undefined,
	};
	const key = enrolledRunnerKey(process.env, { ...lane, workspace });
	const configDirectory =
		process.env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
	const directory = join(configDirectory, "dispatchers", key);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const locks: ReturnType<typeof beginFileLock>[] = [];
	let dispatcher: ServeRunner | undefined;
	let stopping = false;
	let abandoned = false;
	let updating = false;
	let updateTimer: ReturnType<typeof setInterval> | undefined;
	const stopWaiting = new AbortController();
	const stop = () => {
		stopping = true;
		stopWaiting.abort();
		dispatcher?.stop();
	};
	let stopSignal: NodeJS.Signals | undefined;
	const stopBySignal = (signal: NodeJS.Signals) => {
		stopSignal ??= signal;
		stop();
	};
	let restartRequested = false;
	const checkRestart = (version?: string) => {
		if (stopping || !dispatcher?.canRestart(version, restartRequested)) return;
		const reason = dispatcher.hasActiveRuns
			? "wait ended with unfinished runs"
			: "no active runs left";
		supervisorLog(
			process.env,
			`${version ? "update" : "restart"}: ${options.executor} (pid ${process.pid}) ${reason}, restarting from CLI ${CLI_VERSION}${version ? ` onto ${version}` : ""}`,
		);
		updating = true;
		stop();
	};
	const requestRestart = () => {
		restartRequested = true;
		checkRestart();
	};
	process.on("SIGUSR2", requestRestart);
	process.on("SIGTERM", stopBySignal);
	process.on("SIGINT", stopBySignal);
	try {
		// The supervisor reads this record: a runner that waits has not missed
		// its pass, and an earlier runner that outlives its drain time is hung.
		const waiting = new Map<number, number>();
		const recordWait = () =>
			writeRunnerLockWait(directory, {
				pid: process.pid,
				waiting: [...waiting].map(([pid, since]) => ({ pid, since })),
			});
		// Acquire in the same order so overlapping any-local runners cannot deadlock.
		for (const lockKey of options.executor === "any-local" && !scoped
			? [...policyExecutors(routingPolicy), "any-local" as const].map(
					(executor) =>
						enrolledRunnerKey(process.env, {
							organization: org,
							workspace,
							executor,
						}),
				)
			: [key]) {
			const lock = beginFileLock(join(directory, "..", lockKey, "lock"));
			locks.push(lock);
			while (!stopping && !lock.ready()) {
				const blocking = lock.blockingPids();
				let changed = false;
				for (const pid of blocking) {
					if (waiting.has(pid)) continue;
					waiting.set(pid, Date.now());
					changed = true;
					process.stderr.write(
						`Dispatcher waiting for ${pid} to finish draining\n`,
					);
					try {
						appendFileSync(
							join(directory, "dispatcher.log"),
							`${JSON.stringify({
								at: new Date().toISOString(),
								event: "lock-wait",
								reason: `Runner pid ${process.pid} waits for the earlier runner pid ${pid} to exit before it serves`,
							})}\n`,
							{ mode: 0o600 },
						);
					} catch {}
				}
				for (const pid of [...waiting.keys()])
					if (!blocking.includes(pid)) {
						waiting.delete(pid);
						changed = true;
					}
				if (changed) recordWait();
				await new Promise<void>((done) => setTimeout(done, 250));
			}
			if (stopping) return 0;
		}
		writeRunnerLockWait(directory, undefined);
		writeDispatcherHealthSource(directory, options);
		// The first pass is due from now, not from the start of the wait.
		recordDispatcherNextCheck(directory, new Date().toISOString());
		const lane = new Runner(options, directory, deps);
		dispatcher = lane;
		// A backlog pass or gateway cooldown can last longer than the update
		// window. Close admission independently of the pickup clock.
		let checking = false;
		const checkUpdate = async () => {
			if (checking || stopping) return;
			checking = true;
			try {
				const newer = await installedVersion();
				checkRestart(newer && supervised(key) ? newer : undefined);
			} finally {
				checking = false;
			}
		};
		if (!options.once) await checkUpdate();
		if (!options.once && !stopping) {
			updateTimer = setInterval(() => void checkUpdate(), 5_000);
			lane.reportThroughput(stopWaiting.signal);
			const requests = dispatchRequestsDirectory(directory);
			mkdirSync(requests, { recursive: true, mode: 0o700 });
			// Requests are read all the time, not between passes: a pass over a
			// long backlog takes minutes.
			void serveDispatchRequests(requests, stopWaiting.signal, (workItemId) =>
				lane.startRequested(workItemId),
			);
		}
		do {
			try {
				await lane.tick();
			} catch (error) {
				process.stderr.write(`Dispatcher deferred: ${String(error)}\n`);
			}
			if (options.once || stopping) break;
			await checkUpdate();
			if (stopping) break;
			const delay = dispatcher.nextTickDelayMs();
			recordDispatcherNextCheck(
				directory,
				new Date(Date.now() + delay).toISOString(),
			);
			await sleep(delay, undefined, { signal: stopWaiting.signal }).catch(
				() => {},
			);
		} while (!stopping);
		if (options.once) {
			await dispatcher.drain();
			return 0;
		}
		abandoned = !(await dispatcher.drain(RUNNER_STOP_DRAIN_MS));
		if (abandoned)
			process.stderr.write(
				`Dispatcher stopped after draining ${RUNNER_STOP_DRAIN_MS / 1000}s; left ${dispatcher.inFlight().join(", ")} running for the next runner to continue\n`,
			);
		return updating ? RUNNER_UPDATE_EXIT_CODE : 0;
	} finally {
		clearInterval(updateTimer);
		process.off("SIGUSR2", requestRestart);
		process.off("SIGTERM", stopBySignal);
		process.off("SIGINT", stopBySignal);
		if (readRunnerLockWait(directory, process.pid))
			writeRunnerLockWait(directory, undefined);
		for (const lock of locks) lock.release();
		// Let the parent observe the original signal after the runner has drained.
		if (stopSignal) process.kill(process.pid, stopSignal);
		// Lease and heartbeat timers of abandoned work would keep this process,
		// and its stale heartbeats, alive after the lock is released.
		if (abandoned) process.exit(updating ? RUNNER_UPDATE_EXIT_CODE : 0);
	}
}
