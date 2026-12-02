import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { localExecutors, type LocalExecutor } from "./lane-routing";

/** What a tool is doing on this Mac now and how its tasks ended lately. */
export interface ToolLoad {
	running: number;
	waiting: number;
	picks: number;
	providerPicks?: Record<string, number>;
	recent: { finished: number; failed: number; total: number };
}

const FINISHED = new Set(["succeeded", "landed_unverified"]);
const FAILED = new Set(["failed", "expired", "rejected"]);
const RECENT_MS = 14 * 86_400_000;

export function recordToolPick(
	directory: string,
	itemId: string,
	version: number,
	executor: LocalExecutor,
	now = Date.now(),
	routing?: { provider: string; tier: string; workKind: string },
) {
	appendFileSync(
		join(
			directory,
			`tool-picks-${new Date(now).toISOString().slice(0, 10)}.jsonl`,
		),
		JSON.stringify({ itemId, version, executor, at: now, ...routing }) + "\n",
		{ mode: 0o600 },
	);
}

/**
 * Each tool's load from this Mac's runner records: runs in progress,
 * starts in preparation, and settled results of the last 14 days. A
 * cancelled run is neither (a restart or a deferral). Read from files the
 * runners already keep; nothing is sent anywhere.
 */
export function readToolLoad(
	dispatchersDirectory: string,
	now = Date.now(),
	/** True when the path is one runner's own directory, not their parent. */
	single = false,
	executors: readonly LocalExecutor[] = localExecutors,
): Record<LocalExecutor, ToolLoad> {
	const load = Object.fromEntries(
		executors.map((executor) => [
			executor,
			{
				running: 0,
				waiting: 0,
				picks: 0,
				recent: { finished: 0, failed: 0, total: 0 },
			},
		]),
	) as Record<LocalExecutor, ToolLoad>;
	const picks = new Map<
		string,
		{ executor: LocalExecutor; at: number; provider?: string }
	>();
	for (const at of [now - 86_400_000, now]) {
		try {
			const lines = readFileSync(
				join(
					dispatchersDirectory,
					`tool-picks-${new Date(at).toISOString().slice(0, 10)}.jsonl`,
				),
				"utf8",
			)
				.trim()
				.split("\n");
			for (const line of lines) {
				try {
					const pick = JSON.parse(line);
					if (
						pick.at <= now &&
						now - pick.at < 86_400_000 &&
						Object.hasOwn(load, pick.executor)
					)
						picks.set(pick.itemId, pick);
				} catch {
					/* An interrupted append does not erase the other picks. */
				}
			}
		} catch {
			/* No picks on this date. */
		}
	}
	let runners: string[] = [];
	try {
		runners = single ? [""] : readdirSync(dispatchersDirectory);
	} catch {
		return load;
	}
	for (const runner of runners) {
		const directory = join(dispatchersDirectory, runner);
		let files: string[] = [];
		try {
			files = readdirSync(directory).filter(
				(name) => name.endsWith(".json") && name !== "health-source.json",
			);
		} catch {
			continue;
		}
		for (const name of files) {
			const path = join(directory, name);
			try {
				const receipt = JSON.parse(readFileSync(path, "utf8")) as {
					itemId?: string;
					version?: number;
					session?: string;
					phase?: string;
					outcome?: string;
					routing?: { at?: string; executor?: string };
				};
				const executor = (receipt.routing?.executor ??
					receipt.session?.split(":")[0]) as LocalExecutor;
				if (!receipt.itemId || !Object.hasOwn(load, executor)) continue;
				const tool = load[executor];
				if (!tool) continue;
				const pickedAt = Date.parse(receipt.routing?.at ?? "");
				const key = receipt.itemId;
				if (
					pickedAt <= now &&
					now - pickedAt < 86_400_000 &&
					pickedAt > (picks.get(key)?.at ?? 0)
				)
					picks.set(key, { executor, at: pickedAt });
				if (receipt.phase === "running" || receipt.phase === "admitted")
					tool.running++;
				else if (receipt.phase === "preparing") tool.waiting++;
				if (
					receipt.outcome &&
					(FINISHED.has(receipt.outcome) || FAILED.has(receipt.outcome)) &&
					now - statSync(path).mtimeMs <= RECENT_MS
				) {
					tool.recent.total++;
					if (FINISHED.has(receipt.outcome)) tool.recent.finished++;
					else tool.recent.failed++;
				}
			} catch {}
		}
	}
	for (const pick of picks.values()) {
		const tool = load[pick.executor]!;
		tool.picks++;
		if (pick.executor === "thread-host" && typeof pick.provider === "string") {
			tool.providerPicks ??= Object.create(null) as Record<string, number>;
			tool.providerPicks[pick.provider] =
				(tool.providerPicks[pick.provider] ?? 0) + 1;
		}
	}
	return load;
}
