import {
	appendFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { agentTraits } from "./agent-traits";
import { localExecutors, type LocalExecutor } from "./lane-routing";
import {
	readRouteResults,
	routeBackoffs,
	type RouteBackoff,
} from "./lane-route-health";

export interface ProviderRecent {
	attempts: number;
	fastFailures: number;
	failedFastOrOnLimit: number;
	fastFailureBackoffUntil?: number;
	fastFailureBackoffStartedAt?: number;
}

/** What a tool is doing on this Mac now and how its tasks ended lately. */
export interface ToolLoad {
	running: number;
	waiting: number;
	picks: number;
	providerPicks?: Record<string, number>;
	providerRecent?: Record<string, ProviderRecent>;
	routeBackoffs?: ReadonlyMap<string | null, RouteBackoff>;
	recent: { finished: number; failed: number; total: number };
}

const FINISHED = new Set(["succeeded", "landed_unverified"]);
const FAILED = new Set(["failed", "expired", "rejected"]);
const RECENT_MS = 14 * 86_400_000;
const PROVIDER_RECENT_MS = 24 * 60 * 60_000;
const FAST_FAILURE_MS = 30_000;
const FAST_FAILURE_BACKOFF_MS = 15 * 60_000;

export function recordToolPick(
	directory: string,
	itemId: string,
	version: number,
	executor: LocalExecutor,
	now = Date.now(),
	routing?: { provider: string; tier: string; workKind: string },
) {
	const day = new Date(now).toISOString().slice(0, 10);
	const path = join(directory, `tool-picks-${day}.jsonl`);
	const newDay = !existsSync(path);
	appendFileSync(
		path,
		JSON.stringify({ itemId, version, executor, at: now, ...routing }) + "\n",
		{ mode: 0o600 },
	);
	if (!newDay) return;

	const cutoff = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const match = /^tool-picks-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(entry.name);
		if (entry.isFile() && match?.[1] && match[1] < cutoff) {
			// Another dispatcher may have pruned this file already.
			rmSync(join(directory, entry.name), { force: true });
		}
	}
}

type LoadReceipt = {
	itemId?: string;
	session?: string;
	phase?: string;
	outcome?: string;
	failure?: { category?: string };
	attemptId?: string;
	retentionSettledAt?: number;
	quotaStartedAt?: number;
	telemetry?: { startedAt?: string; finishedAt?: string };
	routing?: {
		at?: string;
		executor?: string;
		modelProvider?: string;
		providerKey?: string;
		capacityRefused?: boolean;
	};
};
type ParsedReceipt = {
	stamp: string;
	modifiedAt: number;
	receipt: LoadReceipt;
};

/** Keep only what the load reads, so the cache stays small. */
function loadFields(row: LoadReceipt): LoadReceipt {
	return {
		itemId: row.itemId,
		session: row.session,
		phase: row.phase,
		outcome: row.outcome,
		failure: row.failure && { category: row.failure.category },
		attemptId: row.attemptId,
		retentionSettledAt: row.retentionSettledAt,
		quotaStartedAt: row.quotaStartedAt,
		telemetry: row.telemetry && {
			startedAt: row.telemetry.startedAt,
			finishedAt: row.telemetry.finishedAt,
		},
		routing: row.routing && {
			at: row.routing.at,
			executor: row.routing.executor,
			modelProvider: row.routing.modelProvider,
			providerKey: row.routing.providerKey,
			capacityRefused: row.routing.capacityRefused,
		},
	};
}

/**
 * Receipts parsed by an earlier load, per runner directory, until the file
 * changes. A runner places each Work Item after reading every runner's
 * receipts on this Mac (thousands of files); reading them all again for each
 * item held its event loop for many seconds, and answers that arrived
 * meanwhile were counted as timeouts.
 */
const parsedReceipts = new Map<string, Map<string, ParsedReceipt>>();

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
	const providerRuns = new Map<
		ToolLoad,
		Map<string, Map<string, { endedAt: number; fast: boolean; limit: boolean }>>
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
	const routeResults: ReturnType<typeof readRouteResults> = [];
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
		routeResults.push(...readRouteResults(directory, now));
		const known = parsedReceipts.get(directory);
		const seen = new Map<string, ParsedReceipt>();
		parsedReceipts.set(directory, seen);
		for (const name of files) {
			const path = join(directory, name);
			try {
				const stat = statSync(path);
				const stamp = `${stat.mtimeMs}:${stat.size}`;
				let entry = known?.get(name);
				if (entry?.stamp !== stamp)
					entry = {
						stamp,
						modifiedAt: stat.mtimeMs,
						receipt: loadFields(JSON.parse(readFileSync(path, "utf8"))),
					};
				seen.set(name, entry);
				const { receipt, modifiedAt } = entry;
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
				const finished = FINISHED.has(receipt.outcome ?? "");
				const failed = FAILED.has(receipt.outcome ?? "");
				if (
					failed &&
					(receipt.failure?.category === "credential_exchange" ||
						receipt.failure?.category === "credential_expired")
				)
					continue;
				if (finished || failed) {
					if (now - modifiedAt > RECENT_MS) continue;
					// A run refused for capacity is not a model failure. Its provider
					// limit still feeds the provider backoff below.
					const refused = failed && receipt.routing?.capacityRefused === true;
					if (!refused) {
						tool.recent.total++;
						if (finished) tool.recent.finished++;
						else tool.recent.failed++;
					}
					const provider =
						receipt.routing?.providerKey ?? receipt.routing?.modelProvider;
					if (!provider || !receipt.attemptId) continue;
					const endedAt =
						Date.parse(receipt.telemetry?.finishedAt ?? "") ||
						receipt.retentionSettledAt ||
						modifiedAt;
					if (endedAt > now || now - endedAt > PROVIDER_RECENT_MS) continue;
					const startedAt =
						Date.parse(receipt.telemetry?.startedAt ?? "") ||
						receipt.quotaStartedAt ||
						pickedAt;
					const limit = receipt.routing?.capacityRefused === true;
					const fast =
						receipt.outcome === "failed" &&
						!limit &&
						endedAt >= startedAt &&
						endedAt - startedAt <= FAST_FAILURE_MS;
					const byProvider = providerRuns.get(tool) ?? new Map();
					const runs = byProvider.get(provider) ?? new Map();
					runs.set(receipt.attemptId, { endedAt, fast, limit });
					byProvider.set(provider, runs);
					providerRuns.set(tool, byProvider);
				}
			} catch {}
		}
	}
	for (const [executor, backoffs] of routeBackoffs(routeResults, now)) {
		const tool = load[executor as LocalExecutor];
		if (tool) tool.routeBackoffs = backoffs;
	}
	for (const [tool, providers] of providerRuns) {
		tool.providerRecent = Object.fromEntries(
			Array.from(providers, ([provider, runs]) => {
				const recent = [...runs.values()].sort((a, b) => b.endedAt - a.endedAt);
				const [latest, preceding] = recent;
				const backoffStartedAt =
					latest?.fast &&
					(preceding?.fast || preceding?.limit) &&
					latest.endedAt - preceding.endedAt < FAST_FAILURE_BACKOFF_MS
						? latest.endedAt
						: undefined;
				return [
					provider,
					{
						attempts: recent.length,
						fastFailures: recent.filter((run) => run.fast).length,
						failedFastOrOnLimit: recent.filter((run) => run.fast || run.limit)
							.length,
						// A success breaks the streak. Only another fast failure can renew it.
						fastFailureBackoffStartedAt: backoffStartedAt,
						fastFailureBackoffUntil:
							backoffStartedAt === undefined
								? undefined
								: backoffStartedAt + FAST_FAILURE_BACKOFF_MS,
					} satisfies ProviderRecent,
				];
			}),
		);
	}
	for (const pick of picks.values()) {
		const tool = load[pick.executor]!;
		tool.picks++;
		if (
			agentTraits(pick.executor).tracksProviderLoad &&
			typeof pick.provider === "string"
		) {
			tool.providerPicks ??= Object.create(null) as Record<string, number>;
			tool.providerPicks[pick.provider] =
				(tool.providerPicks[pick.provider] ?? 0) + 1;
		}
	}
	return load;
}
