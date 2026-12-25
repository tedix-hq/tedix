import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportEventLoopDelay } from "./event-loop-delay";
import { OUTSIDE_RUNNER_PROJECT } from "./lane-dispatch-skips";
import { RunnerLog } from "./runner-log";
import { runnerSilentSince } from "./supervise-runner-lifecycle";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

test("logs a revision skip once per reason, across a restart", () => {
	const directory = mkdtempSync(join(tmpdir(), "runner-log-"));
	directories.push(directory);
	const skip = (log: RunnerLog, version: number, reason: string) =>
		log.log("skipped", "item-1", reason, undefined, version);
	const outside = OUTSIDE_RUNNER_PROJECT;
	const first = new RunnerLog(directory, ["--organization", "org_test"]);
	skip(first, 2, outside);
	skip(first, 2, outside);
	skip(first, 2, "Work has no project");
	const restarted = new RunnerLog(directory, ["--organization", "org_test"]);
	skip(restarted, 2, outside);
	skip(restarted, 3, outside);
	const rows = readFileSync(join(directory, "dispatcher.log"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { workVersion: number; reason: string });
	expect(rows.map((row) => [row.workVersion, row.reason])).toEqual([
		[2, outside],
		[2, "Work has no project"],
		[3, outside],
	]);
});

test("reports a blocked event loop without hiding a hung runner", async () => {
	const directory = mkdtempSync(join(tmpdir(), "runner-log-"));
	directories.push(directory);
	const log = new RunnerLog(directory, ["--organization", "org_test"]);
	const startedAt = Date.now();
	const stop = new AbortController();
	reportEventLoopDelay(log.log.bind(log), () => 31, stop.signal, {
		checkMs: 5,
		reportMs: 50,
	});
	await Bun.sleep(10);
	Bun.sleepSync(120);
	await Bun.sleep(20);
	stop.abort();
	const entries = readFileSync(join(directory, "dispatcher.log"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(JSON.parse(line).reason));
	expect(Math.max(...entries.map((row) => row.maxDelayMs))).toBeGreaterThan(90);
	expect(entries[0].openRuns).toBe(31);
	// The timer writes this entry while a pass hangs, so it is no sign of work.
	expect(runnerSilentSince(directory, startedAt - 1)).toBe(true);
	log.log("admitted", "item-1", "Attempt a, codex:b");
	expect(runnerSilentSince(directory, startedAt - 1)).toBe(false);
});
