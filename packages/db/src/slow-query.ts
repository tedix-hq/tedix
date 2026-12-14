/// <reference types="node" />
import { AsyncLocalStorage } from "node:async_hooks";
import type {
	D1Database,
	D1PreparedStatement,
	D1Result,
} from "@cloudflare/workers-types";
import { createLogger } from "@tedix/worker-kit/logger";
import { logQueryFailure } from "./utils/query-failure";

const requestLogger = createLogger<{
	label: string;
	statements: number;
	d1WallMs: number;
	rowsRead: number;
	rowsWritten: number;
	rowsReturned: number;
	maxInFlight: number;
	overloaded: number;
	servedByReplica: number;
	servedKnown: number;
	servedRegions: string;
	topShapes: string;
	topReadShapes: string;
}>({ component: "db.request" });

type D1Analytics = {
	sink?: {
		writeDataPoint(point: {
			indexes: string[];
			blobs: string[];
			doubles: number[];
		}): void;
	};
	worker: string;
	organizationId?: string;
};

type Ledger = {
	analytics?: D1Analytics;
	limiter?: { active: number; limit: number; waiting: Array<() => void> };
	reads?: Map<string, Map<object, Promise<unknown>>>;
	label: string;
	statements: number;
	d1WallMs: number;
	rowsRead: number;
	rowsWritten: number;
	rowsReturned: number;
	inFlight: number;
	maxInFlight: number;
	overloaded: number;
	/** Statements a read replica answered: `meta.served_by_primary`, or a raw() probe. */
	servedByReplica: number;
	/** Statements whose answering instance is known; the share's denominator. */
	servedKnown: number;
	/** Regions that answered, from `meta.served_by_region`. */
	servedRegions: Set<string>;
	shapes: Map<
		string,
		{ n: number; wallMs: number; rowsReturned: number; rowsRead: number }
	>;
};
const ledgers = new AsyncLocalStorage<Ledger>();

/**
 * One summary line per scheduled or queue invocation that used D1 heavily.
 * oRPC calls already report their D1 counters in `tedix.api.procedure`; jobs
 * had no equivalent. Workers Logs adds the trigger and requestId, so overload
 * bursts can be traced to the job. Rows returned are not rows scanned.
 */
export async function withD1Ledger<T>(
	label: string,
	run: () => Promise<T>,
	options: {
		maxInFlight?: number;
		alwaysLog?: boolean;
		analytics?: D1Analytics;
	} = {},
): Promise<T> {
	if (
		options.maxInFlight !== undefined &&
		(!Number.isInteger(options.maxInFlight) || options.maxInFlight < 1)
	)
		throw new Error("D1 concurrency must be a positive integer");
	const ledger: Ledger = {
		// Nested job ledgers keep the ingress sink without importing Worker env.
		analytics: options.analytics ?? ledgers.getStore()?.analytics,
		label,
		limiter:
			options.maxInFlight === undefined
				? undefined
				: { active: 0, limit: options.maxInFlight, waiting: [] },
		statements: 0,
		d1WallMs: 0,
		rowsRead: 0,
		rowsWritten: 0,
		rowsReturned: 0,
		inFlight: 0,
		maxInFlight: 0,
		overloaded: 0,
		servedByReplica: 0,
		servedKnown: 0,
		servedRegions: new Set(),
		shapes: new Map(),
		reads: new Map(),
	};
	let failed = false;
	try {
		return await ledgers.run(ledger, run);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		// Detached work must not retain or refill an invocation's memo.
		ledger.reads?.clear();
		ledger.reads = undefined;
		if (ledger.analytics?.sink) {
			try {
				const normalized = normalizeLabel(label);
				// Slice by code point so a UTF-8 index never ends in a partial character.
				let index = "";
				let bytes = 0;
				const encoder = new TextEncoder();
				for (const character of normalized) {
					const size = encoder.encode(character).length;
					if (bytes + size > 96) break;
					index += character;
					bytes += size;
				}
				ledger.analytics.sink.writeDataPoint({
					indexes: [index],
					blobs: [
						normalized,
						ledger.analytics.worker,
						ledger.overloaded > 0 ? "refused" : failed ? "error" : "ok",
						ledger.analytics.organizationId ?? "",
					],
					doubles: [
						ledger.statements,
						ledger.d1WallMs,
						ledger.rowsRead,
						ledger.rowsWritten,
						ledger.maxInFlight,
						ledger.servedByReplica,
						ledger.servedKnown,
					],
				});
			} catch {
				// Telemetry failure must not replace a response or the original error.
			}
		}
		if (
			options.alwaysLog ||
			ledger.statements >= 25 ||
			ledger.d1WallMs >= 500 ||
			ledger.rowsRead >= 5_000 ||
			ledger.rowsReturned >= 2_000 ||
			ledger.overloaded > 0
		)
			requestLogger.info("D1 use by one request", {
				event: "db.request",
				label,
				statements: ledger.statements,
				d1WallMs: Math.round(ledger.d1WallMs),
				rowsRead: ledger.rowsRead,
				rowsWritten: ledger.rowsWritten,
				rowsReturned: ledger.rowsReturned,
				maxInFlight: ledger.maxInFlight,
				overloaded: ledger.overloaded,
				servedByReplica: ledger.servedByReplica,
				servedKnown: ledger.servedKnown,
				servedRegions: [...ledger.servedRegions].join(","),
				topReadShapes: [...ledger.shapes]
					.sort((a, b) => b[1].rowsRead - a[1].rowsRead)
					.slice(0, 3)
					.map(
						([shape, s]) =>
							`${s.n}x ${s.rowsRead}read ${s.rowsReturned}returned ${shape}`,
					)
					.join(" | "),
				topShapes: [...ledger.shapes]
					.sort((a, b) => b[1].wallMs - a[1].wallMs)
					.slice(0, 3)
					.map(
						([shape, s]) =>
							`${s.n}x ${Math.round(s.wallMs)}ms ${s.rowsReturned}rows ${shape}`,
					)
					.join(" | "),
			});
	}
}

function normalizeLabel(label: string): string {
	return label.replace(
		/\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d+)(?=\/|$)/gi,
		"/:id",
	);
}

/** The enclosing request, scheduled run or queue batch, with path IDs as `:id`. */
export function d1InvocationLabel(): string | undefined {
	const label = ledgers.getStore()?.label;
	return label === undefined ? undefined : normalizeLabel(label);
}

/** Use only an organization already resolved by the ingress; never look one up. */
export function setD1LedgerOrganization(organizationId: string): void {
	const analytics = ledgers.getStore()?.analytics;
	if (analytics) analytics.organizationId = organizationId;
}

/** Share a read only until the enclosing request, scheduled run or queue batch ends. */
export function memoizeD1InvocationRead<T>(
	name: string,
	client: object,
	read: () => Promise<T>,
): Promise<T> {
	const reads = ledgers.getStore()?.reads;
	if (!reads) return read();
	let bindings = reads.get(name);
	if (!bindings) {
		bindings = new Map();
		reads.set(name, bindings);
	}
	const key = getD1BindingKey(client);
	const existing = bindings.get(key);
	if (existing) return existing as Promise<T>;
	const result = read();
	bindings.set(key, result);
	return result;
}

export function invalidateD1InvocationRead(name: string, client: object): void {
	ledgers.getStore()?.reads?.get(name)?.delete(getD1BindingKey(client));
}

/** One permit covers a native call, including a sequential D1 batch. */
async function acquireD1(): Promise<(() => void) | undefined> {
	const limiter = ledgers.getStore()?.limiter;
	if (!limiter) return;
	if (limiter.active >= limiter.limit)
		await new Promise<void>((resolve) => limiter.waiting.push(resolve));
	else limiter.active += 1;
	return () => {
		const next = limiter.waiting.shift();
		if (next) next();
		else limiter.active -= 1;
	};
}

function begin(): Ledger | undefined {
	const ledger = ledgers.getStore();
	if (ledger) {
		ledger.inFlight += 1;
		ledger.maxInFlight = Math.max(ledger.maxInFlight, ledger.inFlight);
	}
	return ledger;
}

type Served = { served_by_primary?: boolean; served_by_region?: string };

function tally(
	ledger: Ledger | undefined,
	sql: string,
	wallMs: number,
	result: D1Result | undefined,
	returned: number,
	error: unknown,
	served = result?.meta as Served | undefined,
): void {
	if (!ledger) return;
	ledger.inFlight -= 1;
	ledger.statements += 1;
	ledger.d1WallMs += wallMs;
	ledger.rowsRead += result?.meta?.rows_read ?? 0;
	ledger.rowsWritten += result?.meta?.rows_written ?? 0;
	ledger.rowsReturned += returned;
	if (typeof served?.served_by_primary === "boolean") ledger.servedKnown += 1;
	if (served?.served_by_primary === false) ledger.servedByReplica += 1;
	if (served?.served_by_region)
		ledger.servedRegions.add(served.served_by_region);
	if (error instanceof Error && /overloaded/i.test(error.message))
		ledger.overloaded += 1;
	const shape = sql.replace(SQL_TOKENS, (token) =>
		/^["`\[]/.test(token) ? token : "?",
	);
	const key = shape.slice(0, 160);
	const entry = ledger.shapes.get(key) ?? {
		n: 0,
		wallMs: 0,
		rowsReturned: 0,
		rowsRead: 0,
	};
	entry.n += 1;
	entry.wallMs += wallMs;
	entry.rowsReturned += returned;
	entry.rowsRead += result?.meta?.rows_read ?? 0;
	ledger.shapes.set(key, entry);
}

function returnedRows(value: unknown): number {
	if (Array.isArray(value)) return value.length;
	const rows = (value as { results?: unknown } | null)?.results;
	if (Array.isArray(rows)) return rows.length;
	return value == null ? 0 : 1;
}

const logger = createLogger<{
	sqlShape: string;
	caller: string;
	durationMs: number | undefined;
	durationSource: string;
	operation: string;
	rowsRead: number;
	statementCount: number;
	sampleRate: number;
}>({ component: "db.slow_query" });

// Keep quoted identifiers, but remove literals and comments even in raw SQL.
const SQL_TOKENS =
	/"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:[^\]])*\]|(?:x)?'(?:''|[^'])*'|--[^\r\n]*|\/\*[\s\S]*?\*\/|\b(?:0x[\da-f]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?)\b/gi;
/**
 * `raw()` results carry no meta, and Drizzle selects use `raw()`. One call in
 * this many runs a trivial `SELECT 1` beside it on the same database or session
 * to learn which instance that session reaches.
 */
const RAW_INSTANCE_SAMPLE = 50;
const observed = new WeakMap<object, object>();
const bindingKeys = new WeakMap<object, object>();

/** Cache identity survives observation and per-request session wrappers. */
export function getD1BindingKey(client: object): object {
	return bindingKeys.get(client) ?? client;
}

export function registerD1BindingKey(client: object, binding: object): void {
	bindingKeys.set(client, getD1BindingKey(binding));
}
const statements = new WeakMap<
	D1PreparedStatement,
	{ native: D1PreparedStatement; sql: string }
>();

function caller(): string {
	return (new Error().stack ?? "")
		.split("\n")
		.slice(1)
		.filter(
			(line) =>
				!/\/slow-query\.(?:ts|js):|node_modules\/.*drizzle-orm/.test(line),
		)
		.slice(0, 6)
		.join("\n");
}

function report(
	sql: string,
	origin: string,
	operation: string,
	durationMs: number | undefined,
	durationSource: string,
	result?: D1Result,
	statementCount?: number,
): void {
	const slow = durationMs !== undefined && durationMs > 1_000;
	if (!slow && (result?.meta?.rows_read ?? 0) <= 100_000) return;
	logger.warn(
		slow ? "D1 operation exceeded 1 s" : "D1 operation read over 100k rows",
		{
			event: slow ? "db.query.slow" : "db.query.large_read",
			sqlShape: sql.replace(SQL_TOKENS, (token) =>
				/^["`\[]/.test(token) ? token : "?",
			),
			caller: origin,
			durationMs,
			durationSource,
			operation,
			rowsRead: result?.meta?.rows_read,
			statementCount,
			sampleRate: 1,
		},
	);
}

/** Never rejects: a failed probe leaves the instance unknown. */
async function sampleInstance(
	database: Pick<D1Database, "prepare">,
): Promise<Served | undefined> {
	try {
		return (await database.prepare("SELECT 1").all()).meta as Served;
	} catch {
		return undefined;
	}
}

/** Observe native execution without changing SQL, bindings, results or errors. */
export function observeD1<T extends Pick<D1Database, "prepare" | "batch">>(
	database: T,
	binding: object = database,
): T {
	// A missing binding keeps failing on first use, inside the caller's error handling.
	if (typeof database !== "object" || database === null) return database;
	const existing = observed.get(database);
	if (existing) return existing as T;
	const wrap = (
		native: D1PreparedStatement,
		sql: string,
	): D1PreparedStatement => {
		const proxy = new Proxy(native, {
			get(target, key) {
				if (key === "bind")
					return (...values: unknown[]) => wrap(target.bind(...values), sql);
				const value = Reflect.get(target, key);
				if (["all", "run", "raw", "first"].includes(String(key)))
					return async (...args: unknown[]) => {
						const origin = caller();
						const release = await acquireD1();
						const ledger = begin();
						const start = performance.now();
						let result: D1Result | undefined;
						let returned = 0;
						let failure: unknown;
						const probe =
							key === "raw" && ledger && Math.random() * RAW_INSTANCE_SAMPLE < 1
								? sampleInstance(database)
								: undefined;
						try {
							if (key === "first") {
								// D1's first() is all() keeping row 0; all() also returns meta.
								result = (await target.all()) as D1Result;
								const row = (result.results[0] ?? null) as Record<
									string,
									unknown
								> | null;
								returned = row == null ? 0 : 1;
								const column = args[0] as string | undefined;
								if (row == null || column === undefined) return row;
								if (row[column] === undefined)
									throw new Error(
										`D1_COLUMN_NOTFOUND: Column not found (${column})`,
									);
								return row[column];
							}
							const valueResult = await Reflect.apply(value, target, args);
							if (key === "all" || key === "run")
								result = valueResult as D1Result;
							if (key !== "run") returned = returnedRows(valueResult);
							return valueResult;
						} catch (error) {
							failure = error;
							logQueryFailure(error, `d1.${String(key)}`, { text: sql });
							throw error;
						} finally {
							const served = probe ? await probe : (result?.meta as Served);
							release?.();
							tally(
								ledger,
								sql,
								performance.now() - start,
								result,
								returned,
								failure,
								served,
							);
							report(
								sql,
								origin,
								String(key),
								performance.now() - start,
								"wall",
								result,
							);
						}
					};
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		statements.set(proxy, { native, sql });
		return proxy;
	};
	const proxy = new Proxy(database, {
		get(target, key) {
			if (key === "prepare")
				return (sql: string) => wrap(target.prepare(sql), sql);
			if (key === "withSession")
				return (...args: unknown[]) =>
					observeD1(
						Reflect.apply(
							Reflect.get(target, key) as D1Database["withSession"],
							target,
							args,
						),
						database,
					);
			if (key === "batch")
				return async (batch: D1PreparedStatement[]) => {
					const origin = caller();
					const release = await acquireD1();
					const ledger = batch.length > 0 ? begin() : undefined;
					const start = performance.now();
					let results: D1Result[] | undefined;
					let failure: unknown;
					try {
						results = await target.batch(
							batch.map((s) => statements.get(s)?.native ?? s),
						);
						return results;
					} catch (error) {
						failure = error;
						logQueryFailure(error, "d1.batch", {
							text:
								batch.length === 1 ? statements.get(batch[0]!)?.sql : undefined,
						});
						throw error;
					} finally {
						release?.();
						const elapsed = performance.now() - start;
						const sqlOf = (statement: D1PreparedStatement) =>
							statements.get(statement)?.sql ?? "<unobserved statement>";
						let untimed = 0;
						batch.forEach((statement, index) => {
							const result = results?.[index];
							if (ledger) {
								// One in-flight slot covers the whole batch.
								if (index > 0) ledger.inFlight += 1;
								tally(
									ledger,
									sqlOf(statement),
									elapsed / batch.length,
									result,
									returnedRows(result),
									index === 0 ? failure : undefined,
								);
							}
							const duration = result?.meta?.duration;
							if (duration === undefined) untimed += 1;
							report(
								sqlOf(statement),
								origin,
								"batch",
								duration,
								duration === undefined ? "unavailable" : "d1",
								result,
							);
						});
						// A batch's wall time cannot be attributed to one statement.
						if (untimed > 0)
							report(
								sqlOf(batch[0]!),
								origin,
								"batch",
								elapsed,
								"batch_wall",
								undefined,
								batch.length,
							);
					}
				};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	registerD1BindingKey(database, binding);
	registerD1BindingKey(proxy, binding);
	observed.set(database, proxy);
	observed.set(proxy, proxy);
	return proxy;
}
