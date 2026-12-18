import { getTableName, is, sql, type SQLWrapper } from "drizzle-orm";
import { pgRawTextOids, PgTable, type PgDialect } from "drizzle-orm/pg-core";
import { QueryPromise } from "drizzle-orm/query-promise";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
// @ts-expect-error pg ships no types for the serializer its own queries use.
import pgUtils from "pg/lib/utils.js";
import { getPostgresRelations } from "../schema-pg/relations";
import type { DbClient } from "../client";
import * as schema from "../schema-pg/core";
import {
	isOwnStatementTimeout,
	logConnectRetry,
	logQueryBudgetExceeded,
	logQueryFailure,
} from "../utils/query-failure";
import { d1InvocationLabel } from "../slow-query";
import { postgresBatch, type BatchResult, type RunAtomicBatch } from "./batch";
import { registerPostgresClient, type CoreStoreStats } from "./client";

const pgTables = new Map<string, Parameters<typeof getTableName>[0]>(
	Object.values(schema)
		.filter((table) => is(table, PgTable))
		.map((table) => [getTableName(table), table]),
);
/** Bind native Pg builders to the shared query surface, with one atomic batch adapter.
 * Lanes must select coreTable() and replace SQLite SQL before enabling their query paths. */
export function adaptPostgresClient(
	native: object,
	run: RunAtomicBatch,
): DbClient {
	const dialect = (native as { dialect: PgDialect }).dialect;
	const raw = (
		query: SQLWrapper | string,
		method: "run" | "all" | "get" | "values",
		mode: "objects" | "arrays" = "objects",
	) => {
		const sequel = typeof query === "string" ? sql.raw(query) : query.getSQL();
		const built = dialect.sqlToQuery(sequel);
		const mapResult = (result: BatchResult) => {
			const rows =
				method === "values" || mode === "arrays"
					? result.rows
					: result.rows.map((row) =>
							Object.fromEntries(
								result.columns.map((name, i) => [name, row[i]]),
							),
						);
			if (method === "run")
				return {
					success: true,
					results: rows,
					meta: { changes: result.count },
				};
			return method === "get" ? rows[0] : rows;
		};
		return new PostgresRaw(sequel, built, mapResult, run);
	};
	Object.assign(native, {
		batch: postgresBatch(run),
		all: (query: SQLWrapper | string, mode?: "objects" | "arrays") =>
			raw(query, "all", mode),
		get: (query: SQLWrapper | string, mode?: "objects" | "arrays") =>
			raw(query, "get", mode),
		values: (query: SQLWrapper | string) => raw(query, "values"),
		run: (query: SQLWrapper | string) => raw(query, "run"),
	});
	registerPostgresClient(native, pgTables);
	return native as DbClient;
}

/** Awaiting executes a singleton batch; construction only compiles native Pg SQL. */
class PostgresRaw<T> extends QueryPromise<T> {
	constructor(
		private readonly sequel: ReturnType<SQLWrapper["getSQL"]>,
		private readonly query: { sql: string; params: unknown[] },
		private readonly mapResult: (result: BatchResult) => T,
		private readonly run: RunAtomicBatch,
	) {
		super();
	}
	getSQL() {
		return this.sequel;
	}
	getQuery() {
		return this.query;
	}
	_prepare() {
		return {
			getQuery: () => this.query,
			mapResult: this.mapResult,
			mode: "arrays",
		};
	}
	async execute(): Promise<T> {
		const [result] = await this.run([this.query]);
		if (!result) throw new Error("Postgres raw result missing");
		return this.mapResult(result);
	}
}
/**
 * Connections one scope may open. A query or batch waits for a free
 * one (CONNECT_TIMEOUT_MS, then once more) and then fails. With one
 * connection, a single slow or abandoned
 * statement made every other query of its request wait behind it (14 Dec 2026:
 * Clef reads behind a routing aggregate, inserts behind abandoned recall
 * arms). Extra connections open only when a query has waited
 * `SCOPE_CONNECTION_SPILL_MS` for a busy one, and close after 5 s idle;
 * Hyperdrive does not limit Worker-side connections.
 */
const SCOPE_CONNECTIONS = 3;
/**
 * Hyperdrive connects take at most ~3.6 s (p99 2.3 s, 15 Dec 2026), but a few
 * sockets never answer and held their query, plus every query queued behind
 * them, for the full wait. A query that never reached Postgres is retried once
 * on a fresh connection, so the total wait stays at 10 s.
 */
const CONNECT_TIMEOUT_MS = 5_000;
const NEVER_SENT = new Set([
	"timeout exceeded when trying to connect",
	"Connection terminated due to connection timeout",
]);
/**
 * Connection-level failures after the query may have been sent: Hyperdrive's
 * own errors (SQLSTATE 58000, e.g. it could not get an origin connection),
 * connection exceptions (class 08) and server shutdown (57P01-57P03), or a
 * socket dropped mid-query. Only a plain SELECT is resent after one.
 */
const CONNECTION_LOST = new Set([
	"Connection terminated unexpectedly",
	"Client has encountered a connection error and is not queryable",
]);
const READ_ONLY = /^\s*select\b/i;

function isConnectionLevel(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as { code?: unknown }).code;
	return (
		CONNECTION_LOST.has(error.message) ||
		(typeof code === "string" &&
			(code === "58000" || code.startsWith("08") || /^57P0[123]$/.test(code)))
	);
}

/**
 * Run a query, retrying it once when it never reached Postgres (on a fresh
 * connection), or when a SELECT failed at the connection level. Logs the
 * failure only after the retry also fails, unless the caller logs it.
 */
export async function queryWithConnectRetry<T>(
	attempt: () => Promise<T>,
	text: string | undefined,
	/** False once the pool closed: a resend would only fail on the ended pool. */
	canRetry: () => boolean = () => true,
	logFailure = true,
): Promise<T> {
	try {
		return await attempt();
	} catch (error) {
		const retry =
			canRetry() &&
			error instanceof Error &&
			(NEVER_SENT.has(error.message) ||
				(READ_ONLY.test(text ?? "") && isConnectionLevel(error)));
		if (!retry) {
			if (logFailure) logQueryFailure(error, "postgres.query", { text });
			throw error;
		}
		logConnectRetry(error, text);
	}
	try {
		return await attempt();
	} catch (error) {
		if (logFailure)
			logQueryFailure(error, "postgres.query", { text, attempt: 2 });
		throw error;
	}
}

/** The parts of pg.Result that decode rows; @types/pg omits them. */
interface RowDecoder extends pg.QueryResult<unknown[]> {
	addFields(fields: unknown[]): void;
	parseRow(fields: unknown[]): unknown[];
	addRow(row: unknown[]): void;
	addCommandComplete(message: unknown): void;
}

/**
 * An atomic batch on a node-postgres connection. Every statement is sent as
 * Parse, Bind, Describe and Execute, then one Sync ends them all: Postgres
 * runs them as one implicit transaction, so a failure rolls back the earlier
 * statements and skips the later ones, and the batch costs one round trip.
 * Parameters are serialized and results decoded as for a single query.
 * (postgres.js, used before 17 Dec 2026, waited for a Describe of each
 * statement first: a 3-statement batch took 4 round trips.)
 */
export class AtomicBatch implements pg.Submittable {
	callback?: (error: Error | null, results?: BatchResult[]) => void;
	readonly #results: RowDecoder[] = [];
	#index = 0;
	#rowError: unknown;
	#done = false;

	constructor(
		readonly statements: readonly { sql: string; params: unknown[] }[],
	) {}

	/** Where the slowest-statement stat points for this batch. */
	get shape() {
		return `batch(${this.statements.length}) ${statementShape(this.statements.at(-1)?.sql) ?? ""}`;
	}

	submit(connection: pg.Connection): Error | undefined {
		let values: unknown[][];
		try {
			// Serialize every value before sending anything, so a bad value
			// cannot leave earlier statements to commit on their own.
			values = this.statements.map((statement) =>
				statement.params.map((value) => pgUtils.prepareValue(value)),
			);
		} catch (error) {
			return error as Error;
		}
		const send = connection as unknown as {
			parse(query: { text: string; name: string; types: string[] }): void;
			bind(config: { values: unknown[] }): void;
			describe(message: { type: "P"; name: string }): void;
			execute(config: { rows: number }): void;
			sync(): void;
		};
		connection.stream.cork?.();
		try {
			this.statements.forEach((statement, index) => {
				send.parse({ text: statement.sql, name: "", types: [] });
				send.bind({ values: values[index]! });
				send.describe({ type: "P", name: "" });
				send.execute({ rows: 0 });
			});
			send.sync();
		} finally {
			connection.stream.uncork?.();
		}
		return undefined;
	}

	#current() {
		return (this.#results[this.#index] ??= new pg.Result(
			"array",
			RAW_TYPES as typeof pg.types,
		) as unknown as RowDecoder);
	}

	handleRowDescription(message: { fields: unknown[] }) {
		this.#current().addFields(message.fields);
	}

	handleDataRow(message: { fields: unknown[] }) {
		if (this.#rowError) return;
		const result = this.#current();
		try {
			result.addRow(result.parseRow(message.fields));
		} catch (error) {
			this.#rowError = error;
		}
	}

	handleCommandComplete(message: unknown) {
		this.#current().addCommandComplete(message);
		this.#index++;
	}

	handleEmptyQuery() {
		this.#current();
		this.#index++;
	}

	handleError(error: Error) {
		// The failure log names the statement that failed.
		if (typeof error === "object" && error && !("index" in error))
			Object.assign(error, { index: this.#index });
		this.#finish(error);
	}

	handleReadyForQuery() {
		if (this.#rowError) return this.#finish(this.#rowError as Error);
		if (this.#index !== this.statements.length)
			return this.#finish(new Error("Postgres batch result count mismatch"));
		this.#finish(
			null,
			this.#results.map((result) => ({
				rows: result.rows,
				count: result.rowCount ?? 0,
				columns: (result.fields ?? []).map((field: pg.FieldDef) => field.name),
			})),
		);
	}

	handlePortalSuspended() {}

	handleCopyInResponse(connection: { sendCopyFail(message: string): void }) {
		connection.sendCopyFail("No source stream defined");
	}

	handleCopyData() {}

	#finish(error: Error | null, results?: BatchResult[]) {
		if (this.#done) return;
		this.#done = true;
		this.callback?.(error, results);
	}
}

/**
 * How long a query waits for a busy connection before opening another.
 * pg.Pool binds a query to the connection it opens for it, so an overlap of
 * two 10 ms reads waited for a new Hyperdrive connection, which sometimes
 * takes 1-2 s, and the scope's close then waited for it too (15 Dec 2026:
 * every tedis.get over 2 s).
 */
export const SCOPE_CONNECTION_SPILL_MS = 50;

/**
 * How long a connect waits before a second connection races it. Hyperdrive
 * connects usually finish in tens of milliseconds, but about 6% of tedix-api
 * requests waited 1-2.7 s for one (15 Dec 2026, Work b49de8c6); a fresh
 * connection started after this delay almost always connects first.
 */
export const CONNECT_HEDGE_MS = 250;

/**
 * Longest a closing scope waits for its active queries: two connect waits
 * (CONNECT_TIMEOUT_MS each) plus a statement.
 */
export const CLOSE_DRAIN_LIMIT_MS = 15_000;

/**
 * A pg.Pool that reuses a soon-free connection before opening another, and
 * races a second connection against one that is slow to connect.
 */
export class ScopePool extends pg.Pool {
	readonly #waiting: (() => void)[] = [];
	/** Queries started and not yet settled, including a pending resend. */
	#active = 0;
	/** Woken when a query settles or a client is released or removed. */
	#onSettle: (() => void)[] = [];
	/** Called when a second connection starts racing a slow one. */
	onHedge?: () => void;

	constructor(config?: pg.PoolConfig) {
		super(config);
		// pg.Pool emits this before returning the client to its idle list.
		this.on("release", () => {
			const next = this.#waiting.shift();
			if (next) queueMicrotask(next);
			this.#settle();
		});
		this.on("remove", () => this.#settle());
	}

	#settle() {
		const waiters = this.#onSettle;
		this.#onSettle = [];
		for (const wake of waiters) wake();
	}

	/** Count `promise` as an active query until it settles. */
	track<T>(promise: Promise<T>): Promise<T> {
		this.#active++;
		return promise.finally(() => {
			this.#active--;
			this.#settle();
		});
	}

	override query(...args: unknown[]): never {
		const run = super.query as (...a: unknown[]) => unknown;
		const callback = args.at(-1);
		if (typeof callback === "function") {
			this.#active++;
			args[args.length - 1] = (...result: unknown[]) => {
				this.#active--;
				this.#settle();
				return callback(...result);
			};
			return run.apply(this, args) as never;
		}
		return this.track(run.apply(this, args) as Promise<unknown>) as never;
	}

	#busy() {
		return (
			this.#active > 0 ||
			this.waitingCount > 0 ||
			this.totalCount > this.idleCount
		);
	}

	/**
	 * End the pool once no query, resend or checked-out client is active.
	 * When one query of a `Promise.all` rejects, its siblings keep running and
	 * may send further queries; ending the pool under them failed each with
	 * "Cannot use a pool after calling end on the pool" (Work 768c36ec).
	 * Waits at most `limitMs`, then ends the pool regardless.
	 */
	async drainAndEnd(limitMs = CLOSE_DRAIN_LIMIT_MS): Promise<void> {
		const deadline = Date.now() + limitMs;
		while (!this.ending && Date.now() < deadline) {
			if (this.#busy()) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await new Promise<void>((resolve) => {
					this.#onSettle.push(resolve);
					timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
				});
				clearTimeout(timer);
				continue;
			}
			// A sibling sends its next query (or a resend) in the task after
			// the previous one settled; end only if none arrived.
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (!this.#busy()) break;
		}
		if (!this.ending) await this.end();
	}

	override connect(): Promise<pg.PoolClient>;
	override connect(callback: Parameters<pg.Pool["connect"]>[0]): void;
	override connect(...args: unknown[]): Promise<pg.PoolClient> | void {
		const hedged = this.#connectHedged();
		const callback = args[0];
		if (typeof callback !== "function") return hedged;
		hedged.then(
			(client) => callback(undefined, client, client.release),
			(error: unknown) => callback(error, undefined, () => undefined),
		);
	}

	#connectHedged(): Promise<pg.PoolClient> {
		return new Promise<pg.PoolClient>((resolve, reject) => {
			let settled = false;
			let attempts = 0;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const attempt = () => {
				attempts++;
				this.#acquire().then(
					(client) => {
						attempts--;
						if (settled) {
							// The slower connection stays in the pool for later queries.
							client.release();
							return;
						}
						settled = true;
						clearTimeout(timer);
						resolve(client);
					},
					(error: unknown) => {
						attempts--;
						if (settled || attempts > 0) return;
						settled = true;
						clearTimeout(timer);
						reject(error);
					},
				);
			};
			attempt();
			timer = setTimeout(() => {
				const max = this.options.max ?? SCOPE_CONNECTIONS;
				if (
					settled ||
					this.ending ||
					this.idleCount > 0 ||
					this.totalCount >= max
				)
					return;
				this.onHedge?.();
				attempt();
			}, CONNECT_HEDGE_MS);
		});
	}

	#acquire(): Promise<pg.PoolClient> {
		const max = this.options.max ?? SCOPE_CONNECTIONS;
		const connect = () =>
			(super.connect as () => Promise<pg.PoolClient>).call(this);
		if (
			this.idleCount > this.waitingCount ||
			this.totalCount === 0 ||
			this.totalCount >= max ||
			this.ending
		)
			return connect();
		const waited = new Promise<void>((resolve) => {
			const proceed = () => {
				clearTimeout(timer);
				const index = this.#waiting.indexOf(proceed);
				if (index >= 0) this.#waiting.splice(index, 1);
				resolve();
			};
			const timer = setTimeout(proceed, SCOPE_CONNECTION_SPILL_MS);
			this.#waiting.push(proceed);
		});
		return waited.then(connect);
	}
}

export function createPostgresStore(
	connectionString: string,
	firstQueryTimingStart?: number,
) {
	// Per request: Hyperdrive owns pooling. Queries and atomic batches use
	// node-postgres, Cloudflare's recommended Hyperdrive driver, which sends a
	// parameterized query or an AtomicBatch in one round trip; postgres.js 4
	// waited for a Describe of each statement first. The pool connects on first
	// use and discards a client whose connection died: pg.Client marks it
	// non-queryable forever, while the pool checks out a fresh client next.
	const stats: CoreStoreStats = { queries: 0 };
	class CountingPgClient extends pg.Client {
		constructor(config?: pg.ClientConfig) {
			super(config);
			// A dropped connection surfaces on the next query; an unheard 'error'
			// event would otherwise be an uncaught exception.
			this.on("error", () => undefined);
		}
		override query(...args: unknown[]): never {
			// pg.Pool calls this only after acquiring a connected client.
			if (firstQueryTimingStart !== undefined && stats.queries === 0)
				stats.firstStatementDispatchedMs = Date.now() - firstQueryTimingStart;
			const config = args[0];
			stats.queries +=
				config instanceof AtomicBatch ? config.statements.length : 1;
			const sentAt = Date.now();
			const queuedAt =
				typeof config === "object" && config
					? queuedAtByQuery.get(config)
					: undefined;
			if (queuedAt !== undefined)
				stats.maxDispatchWaitMs = Math.max(
					stats.maxDispatchWaitMs ?? 0,
					sentAt - queuedAt,
				);
			const settled = () => {
				const ms = Date.now() - sentAt;
				if (ms <= (stats.slowestStatementMs ?? -1)) return;
				stats.slowestStatementMs = ms;
				stats.slowestStatement =
					config instanceof AtomicBatch
						? config.shape
						: statementShape(
								typeof config === "string"
									? config
									: (config as pg.QueryConfig | undefined)?.text,
							);
			};
			const callback = args.at(-1);
			if (typeof callback === "function")
				args[args.length - 1] = (...result: unknown[]) => {
					settled();
					return callback(...result);
				};
			const result = (
				super.query as (...a: unknown[]) => Promise<unknown> | undefined
			).apply(this, args);
			// A callback query returns nothing; a cursor returns its submittable.
			return (
				result instanceof Promise ? result.finally(settled) : result
			) as never;
		}
	}
	// pg.Pool hands the same query config to the client it acquires.
	const queuedAtByQuery = new WeakMap<object, number>();
	class ObservedPgPool extends ScopePool {
		override query(...args: unknown[]): never {
			if (typeof args[0] === "object" && args[0])
				queuedAtByQuery.set(args[0], Date.now());
			const timingStart =
				stats.firstQueryQueuedMs === undefined
					? firstQueryTimingStart
					: undefined;
			if (timingStart !== undefined)
				stats.firstQueryQueuedMs = Date.now() - timingStart;
			const config = args[0] as string | pg.QueryConfig;
			const text = typeof config === "string" ? config : config.text;
			const run = super.query as (...args: unknown[]) => Promise<unknown>;
			const callback = args.at(-1);
			if (typeof callback === "function") {
				args[args.length - 1] = (error: unknown, result: unknown) => {
					if (timingStart !== undefined)
						stats.firstQuerySettledMs = Date.now() - timingStart;
					if (error) logQueryFailure(error, "postgres.query", { text });
					callback(error, result);
				};
				return run.apply(this, args) as never;
			}
			// A batch is retried and logged by its caller, with a fresh AtomicBatch.
			// Tracked as one query, so the pool stays open between a failed
			// attempt and its resend.
			const result = this.track(
				config instanceof AtomicBatch
					? (run.apply(this, args) as Promise<unknown>)
					: queryWithConnectRetry(
							() => run.apply(this, args),
							text,
							() => !this.ending,
						),
			).catch((error: unknown) => {
				if (timingStart !== undefined)
					stats.firstQuerySettledMs = Date.now() - timingStart;
				throw error;
			});
			return (
				timingStart === undefined
					? result
					: result.then((value) => {
							stats.firstQuerySettledMs = Date.now() - timingStart;
							return value;
						})
			) as never;
		}
	}
	const client: ScopePool = new ObservedPgPool({
		connectionString,
		max: SCOPE_CONNECTIONS,
		connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
		idleTimeoutMillis: 5_000,
		Client: CountingPgClient,
	});
	// A dead idle client is removed and reported here; the next query opens a
	// fresh connection instead of failing the scope.
	client.on("error", () => undefined);
	client.onHedge = () => {
		stats.connectHedges = (stats.connectHedges ?? 0) + 1;
	};
	const native = drizzle({ client, relations: getPostgresRelations() });
	const run: RunAtomicBatch = async (statements) => {
		if (statements.length === 1) {
			const [statement] = statements;
			const result = (await client.query({
				text: statement!.sql,
				values: statement!.params,
				rowMode: "array",
				types: RAW_TYPES,
			})) as pg.QueryResult<unknown[]>;
			return [
				{
					rows: result.rows as unknown[][],
					count: result.rowCount ?? 0,
					columns: result.fields.map((field: pg.FieldDef) => field.name),
				},
			];
		}
		try {
			// Only a batch that never reached Postgres is resent.
			return await client.track(
				queryWithConnectRetry(
					() =>
						client.query(
							new AtomicBatch(statements) as unknown as pg.QueryConfig,
						) as unknown as Promise<BatchResult[]>,
					undefined,
					() => !client.ending,
					false,
				),
			);
		} catch (error) {
			const index = (error as { index?: number } | null)?.index;
			const text = index === undefined ? undefined : statements[index]?.sql;
			if (
				isOwnStatementTimeout(
					error,
					statements.map((statement) => statement.sql),
				)
			)
				logQueryBudgetExceeded(
					error,
					"postgres.batch",
					text,
					d1InvocationLabel(),
				);
			else
				logQueryFailure(error, "postgres.batch", {
					text,
					procedure: d1InvocationLabel(),
				});
			throw error;
		}
	};
	return {
		db: adaptPostgresClient(native, run),
		close: () => client.drainAndEnd(),
		stats,
	};
}

/** The table a statement reads or writes, without its column list or values. */
function statementShape(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const from = /\b(?:from|into|update)\s/i.exec(text);
	return (from ? text.slice(from.index) : text)
		.replace(/\s+/g, " ")
		.slice(0, 160);
}

// int8 as a JS number, as D1 returned it (pg defaults to a string). Global for
// this isolate's pg parsers, which Drizzle's node-postgres session falls back to.
pg.types.setTypeParser(20, Number);

// Keep time and timetz text for Tedix raw statements as well as RC6 codec inputs.
const RAW_TEXT_TYPES = new Set([...pgRawTextOids, 1083, 1266]);
export const RAW_TYPES = {
	getTypeParser: ((typeId: number, format?: "text" | "binary") =>
		RAW_TEXT_TYPES.has(typeId)
			? (value: string) => value
			: pg.types.getTypeParser(
					typeId,
					format,
				)) as typeof pg.types.getTypeParser,
};
