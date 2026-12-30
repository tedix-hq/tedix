/**
 * Request-scoped core store for Worker entrypoints.
 *
 * `withCoreStore(env, fn, schedule)` opens one `createCoreStore(env)` client
 * for the async scope of `fn` and closes it when `fn` settles. Each Worker entrypoint owns a scope.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { DbClient } from "../client";
import { d1InvocationLabel } from "../d1-ledger";
import { configureLogStore } from "../log-stores";
import { type DbQueryClient } from "../query-client";
import {
	createCoreStore,
	postgresClientView,
	type CoreStoreEnv,
} from "./client";
import { configureAuditDelivery } from "../queries/audit-delivery-context";
import type { CoreStoreStats } from "./postgres";
import { collectWorkItemChanges } from "./work-change";

export interface CoreStoreScope {
	db: DbClient;
	preconnect?(): void;
	close(): Promise<void>;
	/** Background work (waitUntil) that may still query this client. */
	background?: Promise<unknown>[];
	stats?: CoreStoreStats;
}

/** Database calls of the current scope so far, or undefined outside one. */
export function coreStoreStats(): CoreStoreStats | undefined {
	return storage.getStore()?.stats;
}

export function preconnectCoreStore(): void {
	storage.getStore()?.preconnect?.();
}

/**
 * Register background work started inside a Postgres scope, so the scope's
 * client closes once it settles instead of after a fixed delay. A no-op outside a scope.
 */
export function trackCoreStoreWork(promise: Promise<unknown>): void {
	storage.getStore()?.background?.push(promise);
}

/**
 * `ctx` with `waitUntil` registering each promise via `trackCoreStoreWork`,
 * so an entrypoint can pass `TRACKED_CLOSE_DELAY_MS` to `withCoreStore`.
 */
export function trackedExecutionContext<
	C extends { waitUntil(promise: Promise<unknown>): void },
>(ctx: C): C {
	return new Proxy(ctx, {
		get(target, key) {
			if (key === "waitUntil")
				return (promise: Promise<unknown>) => {
					trackCoreStoreWork(promise);
					target.waitUntil(promise);
				};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

const storage = new AsyncLocalStorage<CoreStoreScope>();

/**
 * Run `fn` with one core store client bound to the async context. Postgres
 * clients are per event; `schedule` (normally `ctx.waitUntil`) receives the
 * close promise so it outlives the response, and is awaited inline when no
 * scheduler is supplied.
 */
export async function withCoreStore<T>(
	env: CoreStoreEnv,
	fn: () => T | Promise<T>,
	schedule?: (promise: Promise<unknown>) => void,
	/** Grace after tracked work; callers that track all waitUntil work pass less. */
	graceMs = UNTRACKED_CLOSE_DELAY_MS,
	/** Route or job name for the scope's query-load log line. */
	label?: string,
	/**
	 * Open a new client even inside an existing scope. Long-running object
	 * work (a Durable Object turn) uses this so its client lives for the work
	 * itself instead of the shorter request or socket scope that launched it.
	 */
	fresh = false,
	/** Request ingress timestamp when the caller needs first-query timing. */
	firstQueryTimingStart?: number,
	/** Per-acquisition bound for a request with a shorter upstream deadline. */
	connectTimeoutMs?: number,
	/** False opens a client without `db.query.*`; see `createCoreStore`. */
	relational = true,
): Promise<T> {
	// A nested scope (an entrypoint wrapping serveFetch, say) reuses the open
	// client instead of holding a second one for the same request.
	if (!fresh && storage.getStore()) return await fn();
	const store = await createCoreStore(
		env,
		firstQueryTimingStart,
		connectTimeoutMs,
		relational,
	);
	// Audit and telemetry history stays in the LOGS_DB partitions.
	configureLogStore(store.db, env, [], postgresClientView(store.db));
	// Audit writes queue on the core outbox, drained to the organization log
	// store and LOGS_DB, exactly as the D1 delivery bindings do.
	configureAuditDelivery(store.db, env);
	// Cron and queue jobs are already named by their query ledger.
	label ??= d1InvocationLabel();
	const background: Promise<unknown>[] = [];
	const startedAt = Date.now();
	const isolate = currentIsolate(startedAt);
	// Writes announce their Work Items once they have settled: after `fn`, and
	// again after background work that wrote later.
	const notes = collectWorkItemChanges(() =>
		storage.run({ ...store, background }, fn),
	);
	try {
		return await notes.result;
	} finally {
		notes.flush();
		const queries = store.stats?.queries ?? 0;
		const finishedAt = Date.now();
		const wallMs = finishedAt - startedAt;
		const requestWallMs =
			firstQueryTimingStart === undefined
				? undefined
				: finishedAt - firstQueryTimingStart;
		if (
			queries >= HEAVY_SCOPE_QUERIES ||
			wallMs >= HEAVY_SCOPE_WALL_MS ||
			(requestWallMs !== undefined && requestWallMs >= 800)
		)
			console.info({
				event: "core_store_scope",
				label: label ?? null,
				...isolate,
				queries,
				wallMs,
				// Tells a slow statement apart from a wait for a connection.
				maxDispatchWaitMs: store.stats?.maxDispatchWaitMs,
				connectHedges: store.stats?.connectHedges,
				slowestStatementMs: store.stats?.slowestStatementMs,
				slowestStatement: store.stats?.slowestStatement,
				repeated: store.stats?.repeated?.(),
				...(requestWallMs !== undefined && {
					requestWallMs,
					firstQueryQueuedMs: store.stats?.firstQueryQueuedMs,
					firstStatementDispatchedMs: store.stats?.firstStatementDispatchedMs,
					firstQuerySettledMs: store.stats?.firstQuerySettledMs,
				}),
			});
		else if (isolate.isolateAgeMs < NEW_ISOLATE_MS)
			console.info({
				event: "new_isolate_scope",
				label: label ?? null,
				...isolate,
				wallMs,
			});
		if (schedule) {
			// Each open client holds ~190 KB, so a fixed linger multiplied by
			// the request rate ran tedix-api isolates out of memory. Close once
			// the tracked background work settles (it may register more while
			// it runs), after a short grace for work started without tracking.
			schedule(
				(async () => {
					await settleBackground(background);
					notes.flush();
					if (graceMs > 0) await sleep(graceMs);
				})().finally(async () => {
					notes.flush();
					const closeStartedAt = Date.now();
					await store.close();
					const closeMs = Date.now() - closeStartedAt;
					const backgroundMs = closeStartedAt - finishedAt;
					if (
						firstQueryTimingStart !== undefined &&
						backgroundMs + closeMs >= 150
					) {
						console.info({
							event: "core_store_cleanup",
							label: label ?? null,
							backgroundMs,
							closeMs,
						});
					}
				}),
			);
		} else {
			// Workflow steps close inline; a usage write the step started
			// (trackCoreStoreWork) must still reach an open pool.
			await settleBackground(background);
			notes.flush();
			await store.close();
		}
	}
}

/** Wait for tracked work, including work it registers, up to the close limit. */
async function settleBackground(background: Promise<unknown>[]) {
	const deadline = Date.now() + BACKGROUND_CLOSE_LIMIT_MS;
	let settled = 0;
	while (settled !== background.length && Date.now() < deadline) {
		settled = background.length;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled(background),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
				}),
			]);
		} finally {
			// A losing deadline still counts toward Worker invocation wall time.
			if (timer !== undefined) clearTimeout(timer);
		}
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A scope at or past either threshold logs its query count and wall time. */
const HEAVY_SCOPE_QUERIES = 8;
const HEAVY_SCOPE_WALL_MS = 1_500;
/** How long scopes name their isolate even when they are not heavy. */
const NEW_ISOLATE_MS = 10_000;

let isolateStart: { isolate: string; at: number } | undefined;

/**
 * Requests in one isolate share a thread, so a request can wait for modules
 * another one loads, and be billed for that CPU. No other log field says which
 * requests those were. Random values are refused at startup, hence the lazy ID.
 */
function currentIsolate(now: number) {
	isolateStart ??= { isolate: crypto.randomUUID().slice(0, 8), at: now };
	return {
		isolate: isolateStart.isolate,
		isolateAgeMs: now - isolateStart.at,
	};
}

/** Longest a scope's client waits for its tracked background work. */
export const BACKGROUND_CLOSE_LIMIT_MS = 30_000;

/** Grace for callers whose waitUntil work is not tracked (Durable Objects, workflows). */
export const UNTRACKED_CLOSE_DELAY_MS = 3_000;

/** Grace for entrypoints that track every waitUntil promise. */
export const TRACKED_CLOSE_DELAY_MS = 250;

/** The request owns the client and closes it after background work settles. */
export function coreDb(_env: CoreStoreEnv): DbClient {
	const scope = storage.getStore();
	if (scope) return scope.db;
	throw new Error(
		"CORE_STORE=postgres database access requires a withCoreStore scope",
	);
}

/**
 * The scoped Postgres client when called inside a Postgres withCoreStore
 * scope, else undefined. Lets helpers that still accept a raw D1 binding
 * follow the selected store instead of silently reading D1.
 */
export function scopedCoreQueryDb(): DbQueryClient | undefined {
	return storage.getStore()?.db as unknown as DbQueryClient | undefined;
}

/** `coreDb` narrowed to the relation-free query surface. */
export function coreQueryDb(env: CoreStoreEnv): DbQueryClient {
	return coreDb(env) as unknown as DbQueryClient;
}
