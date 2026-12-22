import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const minute = 60_000;
type HourlyCount = { current: number; previous: number };
const runEvents = ["admitted", "settled"] as const;
type RunEvent = (typeof runEvents)[number];
type Throughput = Record<RunEvent, HourlyCount>;

export type Metrics = {
	ready: number | null;
	throughput: Throughput | null;
	commits: number | null;
};

function throughputReason(count: HourlyCount | undefined, action: RunEvent) {
	if (!count) return null;
	if (count.current === 0) return `no runs ${action} in 60 minutes`;
	if (count.current < count.previous)
		return `${action} runs fell from ${count.previous} to ${count.current} per hour`;
	return false;
}

export function alertReasons({ ready, throughput, commits }: Metrics) {
	if (!ready) {
		const reason = ready === null ? null : false;
		return { admitted: reason, settled: reason, commits: reason };
	}
	return {
		admitted: throughputReason(throughput?.admitted, "admitted"),
		settled: throughputReason(throughput?.settled, "settled"),
		commits:
			commits === 0
				? "no commits on origin/main in 90 minutes"
				: commits === null
					? null
					: false,
	};
}

export function countThroughput(root: string, now: number): Throughput {
	const hourStart = now - 60 * minute;
	const since = hourStart - 60 * minute;
	const throughput = {
		admitted: { current: 0, previous: 0 },
		settled: { current: 0, previous: 0 },
	};
	for (const dispatcher of readdirSync(root, { withFileTypes: true })) {
		if (!dispatcher.isDirectory()) continue;
		const events = new Set<string>();
		for (const name of ["dispatcher.log", "dispatcher.log.1"]) {
			const path = join(root, dispatcher.name, name);
			// The dispatcher rotates by renaming the active log. Include its backup
			// and deduplicate lines if rotation happens while we're reading.
			try {
				if (statSync(path).mtimeMs < since) continue;
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!runEvents.some((event) => line.includes(`"${event}"`))) continue;
					if (events.has(line)) continue;
					try {
						const entry = JSON.parse(line);
						const event: unknown = entry?.event;
						if (event !== "admitted" && event !== "settled") continue;
						const at = Date.parse(entry.at);
						if (!(at > since && at <= now)) continue;
						events.add(line);
						throughput[event][at > hourStart ? "current" : "previous"]++;
					} catch (error) {
						// The dispatcher may be in the middle of appending the last line.
						if (!(error instanceof SyntaxError)) throw error;
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	return throughput;
}

export function readyCount(output: string): number {
	const page = JSON.parse(output);
	const total: unknown = page?.pagination?.total;
	if (
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total < 0 ||
		!Array.isArray(page.data) ||
		page.data.length !== Math.min(total, 1) ||
		(total > 0 && page.data[0]?.dispatchState !== "ready")
	)
		throw new Error("Invalid list ready count");
	return total;
}
