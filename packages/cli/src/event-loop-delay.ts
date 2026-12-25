import type { RunnerLog } from "./runner-log";

/** The `dispatcher.log` event that reports how long the event loop stood still. */
export const EVENT_LOOP_EVENT = "event-loop";
const REPORT_MS = 10_000;
const CHECK_MS = 500;

function usage() {
	const { userCPUTime, systemCPUTime, majorPageFault } =
		process.resourceUsage();
	return { cpuMs: (userCPUTime + systemCPUTime) / 1000, majorPageFault };
}

/**
 * Writes one entry every ten seconds with the longest time the event loop
 * stood still, so a quiet log tells an idle runner from a blocked one. The
 * CPU time and disk page reads of that block name its kind: a block that used
 * the CPU all along is this runner's own work; one that hardly used it waited
 * for the machine, which was out of CPU or memory or slow on disk.
 */
export function reportEventLoopDelay(
	log: RunnerLog["log"],
	openRuns: () => number,
	signal: AbortSignal,
	{ checkMs = CHECK_MS, reportMs = REPORT_MS } = {},
) {
	let checkedAt = performance.now();
	let reportedAt = checkedAt;
	let used = usage();
	let longest = { ms: 0, cpuMs: 0, pageReads: 0 };
	const timer = setInterval(() => {
		const now = performance.now();
		const current = usage();
		const ms = Math.max(0, now - checkedAt - checkMs);
		if (ms > longest.ms)
			longest = {
				ms,
				cpuMs: current.cpuMs - used.cpuMs,
				pageReads: current.majorPageFault - used.majorPageFault,
			};
		checkedAt = now;
		used = current;
		if (now - reportedAt < reportMs) return;
		log(
			EVENT_LOOP_EVENT,
			undefined,
			JSON.stringify({
				maxDelayMs: Math.round(longest.ms),
				cpuMs: Math.round(longest.cpuMs),
				pageReads: longest.pageReads,
				periodMs: Math.round(now - reportedAt),
				openRuns: openRuns(),
			}),
		);
		reportedAt = now;
		longest = { ms: 0, cpuMs: 0, pageReads: 0 };
	}, checkMs);
	timer.unref();
	signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
