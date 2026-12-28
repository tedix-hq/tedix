import { parseServeOptions, type ServeOptions } from "./lane-serve-options";
import { mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { serveResumeSteps } from "./runner-request";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	dispatchRequestsDirectory,
	serveDispatchRequests,
} from "./lane-dispatch-wake";
import { policyExecutors, readRoutingPolicy } from "./lane-routing";
import { beginFileLock } from "./local-file-lock";
import { enrolledRunnerKey } from "./supervise-runner-records";
import { isRunnerSupervised, recordLockWait } from "./lane-serve-supervision";
import {
	readRunnerLockWait,
	writeRunnerLockWait,
} from "./supervise-runner-process";
import { RUNNER_STOP_DRAIN_MS } from "./supervise-runner-drain";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";
import { supervisorLog } from "./supervise-runtime";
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

/** How long the machine-tools process may take to end after it stopped serving. */
const MACHINE_TOOLS_EXIT_MS = 1_000;

/** Waits for `work`, at most `ms`; false when it was still running then. */
async function endsWithin(work: Promise<void>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<false>((done) => {
		if (Number.isFinite(ms)) timer = setTimeout(() => done(false), ms);
	});
	try {
		return await Promise.race([work.then(() => true as const), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

export function createLaneServeLifecycle(host: LifecycleHost) {
	let stopping = false;
	let restartDeadline: number | undefined;

	const stop = (preserveBridges = false) => {
		stopping = true;
		if (!preserveBridges) host.leases.stopBridges();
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
	function drain(deadlineMs = Number.POSITIVE_INFINITY): Promise<boolean> {
		return endsWithin(
			(async () => {
				await Promise.all(host.running.values());
				await Promise.all(host.identityReads);
				await Promise.all(host.maintenance.pending());
			})(),
			deadlineMs,
		);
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

type ServeRunner = {
	stop(preserveBridges?: boolean): void;
	canRestart(version: string | undefined, requested: boolean): boolean;
	readonly hasActiveRuns: boolean;
	reportThroughput(signal: AbortSignal): void;
	startRequested(workItemId: string): Promise<boolean>;
	startWaiting(): Promise<void>;
	checkPolicyChange?(): Promise<void> | undefined;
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
	if (options.sharedBrowserOnly) {
		const { serveSharedBrowser } = await import("./shared-browser");
		return serveSharedBrowser(options.scope);
	}
	if (options.install) return installLaneService(options);
	if (options.machineToolsOnly) {
		const code = await serveMachineTools(options, installedVersion);
		// Its replacement starts when this process is gone: a closing socket or
		// a policy read that is still ending must not hold that up.
		setTimeout(() => process.exit(code), MACHINE_TOOLS_EXIT_MS).unref();
		return code;
	}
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
	const stopRequested = Promise.withResolvers<void>();
	const stop = (preserveBridges: boolean) => {
		stopping = true;
		stopRequested.resolve();
		stopWaiting.abort();
		dispatcher?.stop(preserveBridges);
	};
	let stopSignal: NodeJS.Signals | undefined;
	const stopBySignal = (signal: NodeJS.Signals) => {
		stopSignal ??= signal;
		stop(signal === "SIGTERM" && isRunnerSupervised(key));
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
		stop(true);
	};
	const requestRestart = () => {
		restartRequested = true;
		checkRestart();
	};
	process.on("SIGUSR2", requestRestart);
	process.on("SIGTERM", stopBySignal);
	process.on("SIGINT", stopBySignal);
	try {
		const waiting = new Map<number, number>();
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
				recordLockWait(directory, waiting, lock.blockingPids());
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
				checkRestart(newer && isRunnerSupervised(key) ? newer : undefined);
				if (!stopping) await lane.checkPolicyChange?.();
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
			void serveResumeSteps(stopWaiting.signal, () => lane.startWaiting());
		}
		let pass = Promise.resolve();
		do {
			pass = lane.tick().catch((error) => {
				process.stderr.write(`Dispatcher deferred: ${String(error)}\n`);
			});
			// A pass over a long backlog or slow reads takes minutes. A stop does
			// not wait for its end, or the supervisor kills this runner first.
			await (options.once ? pass : Promise.race([pass, stopRequested.promise]));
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
		// The pass can still add runs, so it ends before the runs are counted.
		const drainFrom = performance.now();
		const passEnded = await endsWithin(pass, RUNNER_STOP_DRAIN_MS);
		const left = RUNNER_STOP_DRAIN_MS - (performance.now() - drainFrom);
		abandoned = !passEnded || !(await dispatcher.drain(Math.max(0, left)));
		if (abandoned)
			process.stderr.write(
				`Dispatcher stopped after draining ${RUNNER_STOP_DRAIN_MS / 1000}s; left ${[...(passEnded ? [] : ["a pickup pass"]), ...dispatcher.inFlight()].join(", ")} running for the next runner to continue\n`,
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
		// Abandoned runs and inherited lease watches must not keep this process
		// alive after it releases the lock. The lease worker survives the exit.
		if (abandoned || (updating && dispatcher?.hasActiveRuns))
			process.exit(updating ? RUNNER_UPDATE_EXIT_CODE : 0);
	}
}
