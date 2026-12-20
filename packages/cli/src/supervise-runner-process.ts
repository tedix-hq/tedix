import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	fstatSync,
	ftruncateSync,
	openSync,
	readlinkSync,
	readSync,
	statSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { kernelProcessTable } from "./process-facts";
import { LANE_SERVE_COMMAND } from "./supervise-runner-lifecycle";
import { runnerKey, type RunnerDuty } from "./supervise-runner-records";
import { configDir } from "./supervise-runtime";

export {
	killRunner,
	readRunnerLockWait,
	RUN_HEARTBEAT_FILE,
	runnerDutyFromServeOptions,
	runnerProcess,
	runnerServeArgs,
	runnerSilentSince,
	spawnRunner,
	writeRunnerLockWait,
	type RunnerChild,
	type RunnerLockWait,
	type ServeLike,
	type SpawnRunner,
} from "./supervise-runner-lifecycle";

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
