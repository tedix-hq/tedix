/**
 * MCP Worker — per-step budgets for the surface-build path.
 *
 * The surface build has explicit budgets for the expensive upstream calls
 * (skill-cache fetches, `withUpstreamRetry`, the aggregate entry/join
 * deadlines), but every other await on the same path needs one too: the durable
 * cache reads (R2 `get`, `caches.default.match`), the raw
 * `apps.getBySlugWithTools` inside the internal tool resolver, and the direct
 * `skills.listByApp`/`listByOrg` calls in `registerAppSkills`. An unbudgeted
 * await that wedges produces a silent hang with no log line — and several sit
 * inside shared in-flight dedupe promises that are only evicted when the
 * promise settles, so a single wedged await would serve the same silent hang to
 * every subsequent request until the isolate recycles.
 *
 * Three primitives bound the class:
 *
 *  - {@link withStepBudget} — bound one await and, when the budget trips, emit
 *    one structured event naming the wedged step.
 *  - {@link trackInFlightLoad} — register a shared in-flight promise with a
 *    wedge-eviction timer: if it has not settled by `wedgeEvictMs`, it is
 *    removed from the dedupe map (and the eviction reported), so the next
 *    request retries fresh instead of joining a poisoned promise.
 *  - {@link joinInFlightLoad} — bound each caller in its own request context,
 *    including callers whose shared load outlives its originating request.
 *
 * Background cache writes are not budgeted steps: {@link runCacheWrite} limits
 * how many one request uploads at once, so budgeted reads keep a free
 * connection slot, and reports a write that is still slow as `cache_write.slow`.
 * {@link withCacheReadBudget} gives a request's fan-out reads their own lane, so
 * a read's budget measures the read and not its wait for a connection.
 */

import { createMcpLogger } from "../log";

const log = createMcpLogger("mcp.step_budget");

/**
 * Budget for one durable-cache-tier operation (R2 get/put, Workers Cache API
 * match/put, including reading the returned body). Matches the skill-cache
 * per-app fetch budget (`SKILL_SUMMARY_FETCH_TIMEOUT_MS`): a cache tier is
 * strictly cheaper than the upstream fetch it fronts, so it never deserves a
 * larger budget than that fetch — every caller is fail-open and falls through
 * to the next tier or the live path.
 */
export const CACHE_TIER_BUDGET_MS = 2_500;

export class StepBudgetExceededError extends Error {
	readonly code = "STEP_BUDGET_EXCEEDED";
	readonly step: string;
	readonly budgetMs: number;

	constructor(step: string, budgetMs: number) {
		super(`${step} exceeded its ${budgetMs}ms budget`);
		this.name = "StepBudgetExceededError";
		this.step = step;
		this.budgetMs = budgetMs;
	}
}

/**
 * Which part of a step used its budget. `isolate_busy` means the timer ran
 * late because the isolate was running other code, so the awaited store may
 * not have been slow. `blockedMs` is how long other code ran before a cache
 * read started; `lateMs` is how late the budget timer ran.
 */
export type StepBudgetPhase = {
	phase: string;
	queuedMs?: number;
	blockedMs?: number;
	lateMs?: number;
};

/**
 * A streamed step that is still receiving data is slow, not wedged. While it
 * reports progress within the last budget window it keeps running, up to
 * `maxMs` from its start; a stall of one full budget still trips it.
 */
export type StepBudgetProgress = {
	/** `Date.now()` when the step last made progress, if it has started. */
	lastProgressAt: () => number | undefined;
	maxMs: number;
};

/** A budget timer this late was held up by other code in the isolate. */
const LATE_TIMER_MS = 100;

/** The single structured diagnosis line for a wedged step. */
function reportStepBudgetExceeded(
	step: string,
	budgetMs: number,
	resource?: string,
	timeoutLevel: "info" | "warn" | "error" = "error",
	detail?: StepBudgetPhase,
): void {
	log[timeoutLevel]("Step budget exceeded", {
		event: "step_budget.exceeded",
		step,
		budgetMs,
		phase: detail?.phase,
		queuedMs: detail?.queuedMs,
		blockedMs: detail?.blockedMs,
		lateMs: detail?.lateMs,
		resourceKey: resource,
		outcome: "unavailable",
		error: new StepBudgetExceededError(step, budgetMs),
	});
}

/**
 * Await `promise`, but never longer than `budgetMs`. On the budget tripping,
 * emit the structured diagnosis line and reject with
 * {@link StepBudgetExceededError}. The underlying promise keeps running; its
 * eventual settlement never surfaces as an unhandled rejection. A strict
 * deadline skips the extra event-loop turn for a late timer and discards results
 * observed at or after the deadline.
 */
export function withStepBudget<T>(
	step: string,
	budgetMs: number,
	promise: Promise<T>,
	resource?: string,
	timeoutLevel?: "info" | "warn" | "error",
	detail?: StepBudgetPhase,
	policy?: StepBudgetProgress | "strict",
): Promise<T> {
	const strict = policy === "strict";
	const progress = strict ? undefined : policy;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const armedAt = Date.now();
	let dueAt = armedAt + budgetMs;
	const deadline = new Promise<never>((_, reject) => {
		let late = false;
		const expire = () => {
			const now = Date.now();
			const lateMs = now - dueAt;
			// Let I/O that finished while other code held the isolate settle
			// before calling the step slow.
			const isolateBusy = late || lateMs >= LATE_TIMER_MS;
			if (!strict && !late && isolateBusy) {
				late = true;
				timer = setTimeout(expire, 0);
				return;
			}
			const lastProgressAt = progress?.lastProgressAt();
			if (progress && lastProgressAt !== undefined) {
				const nextDueAt = Math.min(
					lastProgressAt + budgetMs,
					armedAt + progress.maxMs,
				);
				if (nextDueAt > now) {
					dueAt = nextDueAt;
					late = false;
					timer = setTimeout(expire, nextDueAt - now);
					return;
				}
			}
			reportStepBudgetExceeded(
				step,
				budgetMs,
				resource,
				timeoutLevel,
				isolateBusy ? { ...detail, phase: "isolate_busy", lateMs } : detail,
			);
			reject(new StepBudgetExceededError(step, budgetMs));
		};
		timer = setTimeout(expire, budgetMs);
	});
	const result = strict
		? promise.finally(() => {
				if (Date.now() >= dueAt) return deadline;
			})
		: promise;
	return Promise.race([result, deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

/**
 * Budgeted cache reads one request runs at a time. With the two write slots
 * this fills the invocation's six connections. A source-app prefetch started
 * one Cache API read per source (30 in one request on 13 Dec 2026); the runtime
 * queued all but six, and the queued reads tripped their budget together.
 * Sampled completed reads took about 30 ms at p50 and 0.1 s at p90.
 */
export const MAX_CONCURRENT_CACHE_READS = 4;
const cacheReadLanes = new WeakMap<object, CacheLane>();

/**
 * Bound one durable-cache read by `readBudgetMs` and sample
 * completed reads. With `ctx`, the read first waits for a slot in its
 * request's read lane and the budget starts when it runs. A read that gets no
 * slot within {@link CACHE_TIER_BUDGET_MS} is skipped as `cache_read.lane_busy`; callers see the
 * same {@link StepBudgetExceededError} and fall through. A timed-out read is a
 * censored observation, so it does not enter the completion sample.
 * `phase` names the read in the budget line, for example `r2_head`.
 *
 * Workers stop the clock while code runs. A read requested after a long
 * synchronous stretch, such as ranking a large catalog, would arm its budget
 * from that stale time and lose the stretch, so the read first yields once to
 * refresh the clock and reports the stretch as `blockedMs`. With `progress`,
 * a read still receiving its body keeps running (see {@link StepBudgetProgress}).
 */
export async function withCacheReadBudget<T>(
	step: string,
	read: () => Promise<T>,
	resource?: string,
	timeoutLevel?: "info" | "warn" | "error",
	ctx?: object,
	phase = "read",
	progress?: StepBudgetProgress,
	readBudgetMs = CACHE_TIER_BUDGET_MS,
): Promise<T> {
	const lane = ctx ? laneFor(cacheReadLanes, ctx) : undefined;
	const calledAt = Date.now();
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	const queuedAt = Date.now();
	const blockedMs = queuedAt - calledAt;
	if (
		lane &&
		!(await enterLane(lane, MAX_CONCURRENT_CACHE_READS, CACHE_TIER_BUDGET_MS))
	) {
		log.warn("Cache read lane busy", {
			event: "cache_read.lane_busy",
			step,
			phase: "lane_wait",
			queuedMs: Date.now() - queuedAt,
			resourceKey: resource,
			outcome: "unavailable",
		});
		throw new StepBudgetExceededError(step, CACHE_TIER_BUDGET_MS);
	}
	const startedAt = Date.now();
	let pending: Promise<T>;
	try {
		pending = read();
	} catch (error) {
		if (lane) leaveLane(lane, MAX_CONCURRENT_CACHE_READS);
		throw error;
	}
	// The slot stays held until the read settles: an abandoned read still holds
	// its connection.
	if (lane)
		void pending
			.catch(() => {})
			.finally(() => leaveLane(lane, MAX_CONCURRENT_CACHE_READS));
	const value = await withStepBudget(
		step,
		readBudgetMs,
		pending,
		resource,
		timeoutLevel,
		{ phase, queuedMs: startedAt - queuedAt, blockedMs },
		progress,
	);
	if (Math.random() < 0.1) {
		log.info("Cache read completed", {
			event: "cache_read.completed",
			step,
			phase,
			durationMs: Date.now() - startedAt,
			queuedMs: startedAt - queuedAt,
			blockedMs,
			outcome: "ok",
			reason: value == null ? "miss" : undefined,
		});
	}
	return value;
}

/**
 * Background snapshot writes one request may upload at a time.
 *
 * A Worker invocation has six subrequests waiting for response headers, and a
 * cache or R2 put waits until its whole body is uploaded. A root rebuild queued
 * dozens of multi-MB nested snapshot puts, so the budgeted reads behind them
 * (R2 head, revalidation lease, skill summaries) waited for a free slot and
 * tripped their 2.5 s budget (11 Dec 2026). Two writes leave four slots for reads.
 */
export const MAX_CONCURRENT_CACHE_WRITES = 2;
/**
 * A background write is not on the request path, so it has no step budget.
 * Report one that is still uploading after 10 s: `waitUntil` ends 30 s after
 * the response, and a write cut off there leaves the tier empty.
 */
export const CACHE_WRITE_SLOW_MS = 10_000;

type CacheLane = { active: number; waiting: Array<() => void> };
const cacheWriteLanes = new WeakMap<object, CacheLane>();

function laneFor(lanes: WeakMap<object, CacheLane>, ctx: object): CacheLane {
	let lane = lanes.get(ctx);
	if (!lane) {
		lane = { active: 0, waiting: [] };
		lanes.set(ctx, lane);
	}
	return lane;
}

/** Take a slot, waiting at most `waitMs` when given. A finishing holder hands
 * its slot to the first waiter (see {@link leaveLane}). */
function enterLane(
	lane: CacheLane,
	max: number,
	waitMs?: number,
): Promise<boolean> {
	if (lane.active < max) {
		lane.active++;
		return Promise.resolve(true);
	}
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const take = () => {
			if (timer) clearTimeout(timer);
			resolve(true);
		};
		lane.waiting.push(take);
		if (waitMs !== undefined) {
			timer = setTimeout(() => {
				const index = lane.waiting.indexOf(take);
				if (index >= 0) lane.waiting.splice(index, 1);
				resolve(false);
			}, waitMs);
		}
	});
}

function leaveLane(lane: CacheLane, max: number): void {
	const next = lane.active <= max ? lane.waiting.shift() : undefined;
	if (next) next();
	else lane.active--;
}

/**
 * Run one background cache write in its request's write lane and report it if
 * it is still running after {@link CACHE_WRITE_SLOW_MS}. `start` runs only when
 * the lane has room, so build the body inside it. `immediate` starts at once
 * (still holding a slot) for a body that is already streaming, such as a teed
 * branch that would otherwise buffer in memory. Without a request context the
 * write starts at once.
 */
export async function runCacheWrite<T>(
	step: string,
	start: () => Promise<T>,
	options: {
		ctx?: object;
		resource?: string;
		immediate?: boolean;
	} = {},
): Promise<T> {
	const lane = options.ctx ? laneFor(cacheWriteLanes, options.ctx) : undefined;
	const queuedAt = Date.now();
	if (lane) {
		if (options.immediate) lane.active++;
		else await enterLane(lane, MAX_CONCURRENT_CACHE_WRITES);
	}
	const startedAt = Date.now();
	const timer = setTimeout(() => {
		log.warn("Background cache write is slow", {
			event: "cache_write.slow",
			step,
			thresholdMs: CACHE_WRITE_SLOW_MS,
			queuedMs: startedAt - queuedAt,
			resourceKey: options.resource,
		});
	}, CACHE_WRITE_SLOW_MS);
	try {
		return await start();
	} finally {
		clearTimeout(timer);
		if (lane) leaveLane(lane, MAX_CONCURRENT_CACHE_WRITES);
	}
}

/**
 * Register a shared in-flight load in its dedupe map with wedge eviction.
 *
 * Every await inside the loads that use this is individually budgeted, so a
 * healthy or merely-slow load always settles well inside `wedgeEvictMs` — the
 * timer is defense-in-depth for the failure mode the budgets cannot prove
 * impossible: a promise that never settles. When it fires, the entry is
 * evicted (next request builds fresh) and the eviction is reported with the
 * same structured diagnosis line. Settlement (either way) clears the timer and
 * evicts normally, so callers must not delete the entry themselves.
 */
export function trackInFlightLoad<K, V>(
	map: Map<K, Promise<V>>,
	key: K,
	load: Promise<V>,
	options: { step: string; wedgeEvictMs: number; resource?: string },
): void {
	map.set(key, load);
	const timer = setTimeout(() => {
		if (map.get(key) === load) {
			map.delete(key);
			reportStepBudgetExceeded(
				options.step,
				options.wedgeEvictMs,
				options.resource,
			);
		}
	}, options.wedgeEvictMs);
	load
		.catch(() => {})
		.finally(() => {
			clearTimeout(timer);
			if (map.get(key) === load) {
				map.delete(key);
			}
		});
}

/** Bound this request's wait even when the request that owns the load has ended.
 * Evict only that load on timeout, so a later request can rebuild safely.
 */
export async function joinInFlightLoad<K, V>(
	map: Map<K, Promise<V>>,
	key: K,
	load: Promise<V>,
	options: { step: string; budgetMs: number; resource?: string },
): Promise<V> {
	try {
		return await withStepBudget(
			options.step,
			options.budgetMs,
			load,
			options.resource,
		);
	} catch (error) {
		if (error instanceof StepBudgetExceededError && map.get(key) === load) {
			map.delete(key);
		}
		throw error;
	}
}
