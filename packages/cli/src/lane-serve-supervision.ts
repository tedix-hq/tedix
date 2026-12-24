import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { writeRunnerLockWait } from "./supervise-runner-process";
import { readRunnerDuties } from "./supervise-runner-records";
import { runnerKey } from "./supervise-runner-schema";

/** Whether the supervisor has this runner enabled and will restart it after exit. */
export function isRunnerSupervised(key: string): boolean {
	try {
		return readRunnerDuties(process.env).some(
			(duty) => duty.enabled && runnerKey(duty) === key,
		);
	} catch {
		return false;
	}
}

/** The supervisor uses this record to distinguish waiting from a missed pass or a hung predecessor. */
export function recordLockWait(
	directory: string,
	waiting: Map<number, number>,
	blocking: readonly number[],
): void {
	let changed = false;
	for (const pid of blocking) {
		if (waiting.has(pid)) continue;
		waiting.set(pid, Date.now());
		changed = true;
		process.stderr.write(`Dispatcher waiting for ${pid} to finish draining\n`);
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
	for (const pid of waiting.keys())
		if (!blocking.includes(pid)) {
			waiting.delete(pid);
			changed = true;
		}
	if (changed)
		writeRunnerLockWait(directory, {
			pid: process.pid,
			waiting: [...waiting].map(([pid, since]) => ({ pid, since })),
		});
}
