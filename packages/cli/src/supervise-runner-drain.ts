import { join } from "node:path";
import { dispatcherCliVersion } from "./dispatcher-health-source";
import { fileLockOwnerPid } from "./local-file-lock";
import { CLI_VERSION } from "./shared";
import { alive, configDir } from "./supervise-runtime";
import { readRunnerChildRecord } from "./supervise-runner-records";
import {
	runnerKey,
	runnerTag,
	type RunnerDuty,
} from "./supervise-runner-schema";
import { readRunnerLockWait } from "./supervise-runner-process";

/**
 * A stopping runner takes no new Work. Its replacement can continue the same
 * sessions and checkouts, but must wait for the executor's lock.
 */
export const RUNNER_STOP_DRAIN_MS = 10_000;
/** A stopping runner still alive this long after its drain time is hung. Together
 * with the drain time and the replacement's start this stays under 30 seconds. */
const PREDECESSOR_GRACE_MS = 5_000;

interface PredecessorDeps {
	env: NodeJS.ProcessEnv;
	identity: (pid: number, runner: RunnerDuty) => string | undefined;
	runnerProcess: (pid: number) => boolean;
	signal: (pid: number, signal: NodeJS.Signals) => void;
	kill: (pid: number) => void;
	log: (line: string) => void;
}

type Reconciliation =
	| { state: "adopted"; pid: number; startedAt: number; identity: string }
	| { state: "waiting" | "unknown"; lastProblem: string };

/** Identifies earlier runner processes and gives them time to drain. */
export class RunnerPredecessors {
	private readonly retiring = new Map<
		string,
		Map<number, { identity: string; since: number }>
	>();
	private readonly reportedLockWaits = new Set<string>();

	constructor(private readonly deps: PredecessorDeps) {}

	/** Adopt a current runner when allowed, or wait for confirmed predecessors to exit. */
	reconcile(
		runner: RunnerDuty,
		now: number,
		logPids: number[],
		{ adopt = true } = {},
	): Reconciliation | undefined {
		const {
			env,
			identity: processIdentity,
			runnerProcess,
			signal,
			log,
		} = this.deps;
		const key = runnerKey(runner);
		const retained = readRunnerChildRecord(env, runner);
		const pending = this.retiring.get(key);
		const predecessors = new Map<number, string>();
		for (const [pid, previous] of pending ?? []) {
			if (processIdentity(pid, runner) === previous.identity)
				predecessors.set(pid, previous.identity);
		}
		for (const pid of logPids) {
			if (predecessors.has(pid)) continue;
			if (!runnerProcess(pid)) continue;
			const identity = processIdentity(pid, runner);
			if (identity) predecessors.set(pid, identity);
		}
		const pid = retained.pid;
		const startedAt = retained.startedAt;
		const liveRecord =
			pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && alive(pid);
		// One read per process: a second one that fails on a busy machine would
		// retire a runner that only needs adopting.
		const identity = liveRecord
			? (predecessors.get(pid) ?? processIdentity(pid, runner))
			: undefined;
		const verified =
			liveRecord &&
			startedAt !== undefined &&
			Number.isFinite(startedAt) &&
			startedAt > 0 &&
			identity &&
			identity === retained.identity;
		if (verified) {
			const directory = join(configDir(env), "dispatchers", key);
			if (
				adopt &&
				!retained.stopRequestedAt &&
				!pending &&
				(predecessors.size === 0 ||
					(predecessors.size === 1 && predecessors.has(pid))) &&
				dispatcherCliVersion(directory, pid) === CLI_VERSION &&
				fileLockOwnerPid(join(directory, "lock")) === pid
			)
				return { state: "adopted", pid, startedAt, identity };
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
				log(`${runnerTag(runner, pid)} stopping earlier runner`);
				signal(pid, "SIGTERM");
			} else if (now - since >= RUNNER_STOP_DRAIN_MS + PREDECESSOR_GRACE_MS) {
				log(
					`${runnerTag(runner, pid)} earlier runner did not exit; sending SIGKILL`,
				);
				signal(pid, "SIGKILL");
			}
		}
		if (retiring.size) {
			this.retiring.set(key, retiring);
			return {
				state: "waiting",
				lastProblem: "Waiting for earlier runner processes to exit",
			};
		}
		this.retiring.delete(key);
		if (liveRecord)
			return {
				state: "unknown",
				lastProblem:
					"A retained process is alive but its identity could not be verified; waiting for it to exit",
			};
	}

	/**
	 * A runner waiting on a predecessor's lock has not missed a pass. If the
	 * predecessor is hung, kill it rather than restarting the waiting runner.
	 */
	waitingForLock(
		directory: string,
		runner: RunnerDuty,
		runnerPid: number,
		now: number,
	) {
		const { runnerProcess, kill, log } = this.deps;
		const blockers =
			readRunnerLockWait(directory, runnerPid)?.waiting.filter((row) =>
				alive(row.pid),
			) ?? [];
		for (const { pid, since } of blockers) {
			if (now - since <= RUNNER_STOP_DRAIN_MS + PREDECESSOR_GRACE_MS) continue;
			const pair = `${runnerPid}:${pid}`;
			if (!runnerProcess(pid)) {
				if (!this.reportedLockWaits.has(pair))
					log(
						`${runnerTag(runner, runnerPid)} waits for pid ${pid}, which is not a runner; left alone`,
					);
				this.reportedLockWaits.add(pair);
				continue;
			}
			log(
				`${runnerTag(runner, runnerPid)} has waited ${Math.round((now - since) / 1000)}s for the earlier runner pid ${pid}, past its ${RUNNER_STOP_DRAIN_MS / 1000}s drain time; killing pid ${pid}`,
			);
			kill(pid);
		}
		return blockers.length > 0;
	}
}
