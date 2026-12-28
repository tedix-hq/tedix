import { alive } from "./process-alive";
import { spawnClamped } from "./supervise-runner-lifecycle";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MACHINE_COMMAND_ANSWER_WINDOW_MS } from "@tedix/api-contract/schemas/machine-constants";
import { z } from "zod";
import { laneChildEnv } from "./lane-child-env";
import { laneProcessIdentity } from "./lane-process-recovery";
import { fileLockOwnerPid } from "./local-file-lock";
import {
	machineRunningCallPath,
	machineToolsIdentity,
} from "./machine-tools-identity";
import { CLI_VERSION, selfCommand } from "./shared";
import { configDir, supervisorLog } from "./supervise-runtime";
import { readRunnerDuties } from "./supervise-runner-records";
import { runnerKey } from "./supervise-runner-schema";
import {
	capRunnerLog,
	type RunnerChild,
	runnerServeArgs,
} from "./supervise-runner-process";
import {
	isPlannedRunnerRestart,
	RUNNER_SETTLED_AFTER_MS,
	RUNNER_UPDATE_EXIT_CODE,
	runnerRestartBackoff,
} from "./supervise-runner-restart";
import type { RunnerDutiesDeps } from "./supervise-runners";

export const MACHINE_TOOLS_LOG = "dev.tedix.machine-tools.log";
const MACHINE_TOOLS_STOP_GRACE_MS = 10_000;

const runningCallSchema = z.object({ pid: z.number(), startedAt: z.number() });

/** What the next supervisor needs to take over the running process. */
const recordSchema = z.object({
	pid: z.number().int().min(2),
	startedAt: z.number().positive(),
	organization: z.string().min(1),
	/** The CLI version the process was started on. */
	version: z.string(),
	identity: z.string().optional(),
	stopRequestedAt: z.number().optional(),
});
type MachineToolsRecord = z.infer<typeof recordSchema>;

interface RunningMachineTools extends MachineToolsRecord {
	/** Set when this supervisor started it; an adopted one is only watched by pid. */
	child?: RunnerChild;
	/** When an adopted process on another CLI version is stopped as hung. */
	leaveBy?: number;
	stopTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Keeps one process per machine answering a tedi's machine tool calls, apart
 * from the runners: a runner busy with agent runs answered them minutes late.
 * It is started with the arguments of the runner the saved settings pick, so
 * it signs in as that runner does, and restarted like a runner. Like a runner
 * it goes on when a restarting supervisor leaves it, and the next one adopts it.
 */
export class MachineToolsDuty {
	private running: RunningMachineTools | undefined;
	private exits: number[] = [];
	private restartAt = 0;
	/** Between the old and the new process: check again in seconds. */
	private replacing = false;

	constructor(
		private readonly deps: Pick<
			RunnerDutiesDeps,
			"env" | "now" | "log" | "spawn" | "program" | "identity" | "signalRunner"
		>,
	) {}

	private log(line: string) {
		(this.deps.log ?? ((l) => supervisorLog(this.deps.env, l)))(
			`machine tools: ${line}`,
		);
	}

	private now() {
		return (this.deps.now ?? Date.now)();
	}

	isRunning(): boolean {
		return this.running !== undefined;
	}

	/** Whether the process left and its replacement does not wait for the regular check. */
	replacementDue(): boolean {
		return this.replacing || this.adoptedExited();
	}

	/** `installed` is the CLI version on disk once it is newer than this supervisor. */
	tick(installed?: string): void {
		this.replacing = false;
		// Nobody reports the exit of an adopted process.
		if (this.running && this.adoptedExited())
			this.noteEnded(this.running, RUNNER_UPDATE_EXIT_CODE);
		const waiting = !this.running && this.adopt();
		if (this.running && !this.running.identity) {
			// The read right after a start can fail on a busy machine.
			this.running.identity = this.identity(this.running);
			if (this.running.identity) this.writeRecord(this.running);
		}
		let runners;
		try {
			runners = readRunnerDuties(this.deps.env);
		} catch {
			// The runners check reports an unreadable file; leave the process be.
			return;
		}
		const key = machineToolsIdentity(this.deps.env, runners).serving?.key;
		const runner = runners.find(
			(entry) => entry.enabled && runnerKey(entry) === key,
		);
		if (!runner) return this.stop();
		const log = join(configDir(this.deps.env), MACHINE_TOOLS_LOG);
		capRunnerLog(log);
		if (
			this.running?.leaveBy &&
			performance.now() >= this.running.leaveBy &&
			!this.runningCall(this.running.pid)
		) {
			this.log("did not leave for the installed CLI in time");
			return this.stop();
		}
		if (waiting) {
			this.replacing = true;
			return;
		}
		const now = this.now();
		if (this.running || this.restartAt > now) return;
		const [command, prefix] = (this.deps.program ?? selfCommand)();
		let child: RunnerChild | undefined;
		try {
			child = (this.deps.spawn ?? spawnClamped)(
				command,
				[...prefix, ...runnerServeArgs(runner), "--machine-tools-only"],
				{ cwd: homedir(), env: laneChildEnv(this.deps.env), log },
			);
		} catch {
			/* Counted as an exit below. */
		}
		if (!child?.pid) return this.noteExit(null, now);
		const entry: RunningMachineTools = {
			child,
			pid: child.pid,
			startedAt: now,
			organization: runner.organization,
			version: installed ?? CLI_VERSION,
		};
		entry.identity = this.identity(entry);
		this.running = entry;
		this.writeRecord(entry);
		this.log(`started (pid ${child.pid})`);
		child.onExit((code) => {
			if (this.running === entry) this.noteEnded(entry, code);
		});
	}

	private adoptedExited() {
		return Boolean(
			this.running && !this.running.child && !alive(this.running.pid),
		);
	}

	/** True while the process runs a call that could still be within its time. */
	private runningCall(pid: number) {
		try {
			const call = runningCallSchema.parse(
				JSON.parse(readFileSync(machineRunningCallPath(this.deps.env), "utf8")),
			);
			return (
				call.pid === pid &&
				this.now() - call.startedAt < MACHINE_COMMAND_ANSWER_WINDOW_MS
			);
		} catch {
			return false;
		}
	}

	private identity({
		pid,
		organization,
	}: Pick<MachineToolsRecord, "pid" | "organization">) {
		return (this.deps.identity ?? laneProcessIdentity)(
			pid,
			organization,
			homedir(),
		);
	}

	private recordPath() {
		return join(configDir(this.deps.env), "supervisor", "machine-tools.json");
	}

	private writeRecord(entry: RunningMachineTools, stopRequestedAt?: number) {
		const path = this.recordPath();
		const { pid, startedAt, organization, version, identity } = entry;
		const record: MachineToolsRecord = {
			pid,
			startedAt,
			organization,
			version,
			identity,
			stopRequestedAt,
		};
		try {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
			renameSync(`${path}.tmp`, path);
		} catch {
			/* Without it the next process waits for this one's lock. */
		}
	}

	/**
	 * Takes over the process an earlier supervisor left. True when one may be
	 * there that cannot be verified yet: a second one is not started beside it.
	 */
	private adopt(): boolean {
		let record: MachineToolsRecord;
		try {
			record = recordSchema.parse(
				JSON.parse(readFileSync(this.recordPath(), "utf8")),
			);
		} catch {
			return false;
		}
		const { pid } = record;
		const identity = alive(pid) ? this.identity(record) : undefined;
		if (identity && identity === (record.identity ?? identity)) {
			const entry: RunningMachineTools = {
				...record,
				identity,
				// It leaves by itself for a newer CLI once no call is running.
				// One still here after the longest call could have ended is hung.
				...(record.version === CLI_VERSION
					? {}
					: { leaveBy: performance.now() + MACHINE_COMMAND_ANSWER_WINDOW_MS }),
			};
			this.running = entry;
			this.log(`adopted (pid ${pid}, CLI ${record.version})`);
			if (record.stopRequestedAt) this.stop();
			return false;
		}
		if (
			alive(pid) &&
			!identity &&
			(this.now() - record.startedAt < RUNNER_SETTLED_AFTER_MS ||
				fileLockOwnerPid(
					join(configDir(this.deps.env), "machine-tools", "lock"),
				) === pid)
		)
			return true;
		rmSync(this.recordPath(), { force: true });
		return false;
	}

	private noteEnded(entry: RunningMachineTools, code: number | null) {
		this.running = undefined;
		rmSync(this.recordPath(), { force: true });
		if (entry.stopTimer !== undefined) {
			clearTimeout(entry.stopTimer);
			this.replacing = true;
			return this.log("exited after stop request");
		}
		const at = this.now();
		// Left for changed settings or an updated CLI: start again at once.
		if (isPlannedRunnerRestart(code, at - entry.startedAt)) {
			this.replacing = true;
			return this.log("left to restart on the current settings and CLI");
		}
		this.noteExit(code, at);
	}

	private noteExit(code: number | null, now: number) {
		const { exits, delay } = runnerRestartBackoff(this.exits, now);
		this.exits = exits;
		this.restartAt = now + delay;
		this.log(
			`exited (${code === null ? "no exit code" : `code ${code}`}); restart in ${Math.round(delay / 1000)}s`,
		);
	}

	/** False when an adopted process could not be verified, so it got no signal. */
	private signal(entry: RunningMachineTools, signal: NodeJS.Signals) {
		if (entry.child) {
			entry.child.stop(signal);
			return true;
		}
		if (!entry.identity || this.identity(entry) !== entry.identity)
			return false;
		try {
			(this.deps.signalRunner ?? process.kill)(-entry.pid, signal);
		} catch {
			/* Already gone. */
		}
		return true;
	}

	/** Called when no runner serves machine tools and when the supervisor stops its runners. */
	stop(): void {
		const entry = this.running;
		if (!entry || entry.stopTimer !== undefined) return;
		if (!this.signal(entry, "SIGTERM")) return;
		this.log("stopping");
		this.writeRecord(entry, this.now());
		entry.stopTimer = setTimeout(() => {
			this.log("did not exit after SIGTERM; sending SIGKILL");
			// Not verified this time: the next check asks it to stop again.
			if (!this.signal(entry, "SIGKILL")) entry.stopTimer = undefined;
		}, MACHINE_TOOLS_STOP_GRACE_MS).unref();
	}
}
