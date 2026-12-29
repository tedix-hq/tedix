import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { getPostgresRelations } from "../schema-pg/relations";
import { d1InvocationLabel } from "../d1-ledger";
import {
	isOwnStatementTimeout,
	logQueryBudgetExceeded,
	logQueryFailure,
} from "../utils/query-failure";
import type { BatchResult, RunAtomicBatch } from "./batch";
import { adaptPostgresClient } from "./postgres-adapter";
import { AtomicBatch } from "./postgres-atomic-batch";
import {
	CONNECT_TIMEOUT_MS,
	queryWithConnectRetry,
	SCOPE_CONNECTIONS,
	ScopePool,
} from "./postgres-pool";
import { RAW_TYPES } from "./postgres-types";
import { currentQuerySignal } from "./query-signal";
import { shareRead } from "./shared-reads";

export interface CoreStoreStats {
	queries: number;
	/** Round trips sent: a batch counts once. */
	calls: number;
	/** Summed time of those round trips; overlapping ones each count in full. */
	statementMs: number;
	/** Lookups in the shared identity cache, which is not part of the database. */
	cacheReads?: number;
	/** Those that brought no usable answer, so the database was read as well. */
	cacheMisses?: number;
	/** Summed time of those lookups. */
	cacheMs?: number;
	firstQueryQueuedMs?: number;
	firstStatementDispatchedMs?: number;
	firstQuerySettledMs?: number;
	/** Second connections raced against a slow first connect. */
	connectHedges?: number;
	/** Longest wait of one statement for a connected client (pool or connect). */
	maxDispatchWaitMs?: number;
	/** Longest single statement once sent, and where it read from. */
	slowestStatementMs?: number;
	slowestStatement?: string;
	/** The statements sent more than twice, most often first. */
	repeated?: () => string[];
}

type SentStatement = { sql: string; ms: number };

const SENT_LIMIT = 500;

/** What one request sent more than twice: `12x 340ms from "work_items" ...`. */
function repeatedStatements(sent: SentStatement[]) {
	const shapes = new Map<string, { times: number; ms: number }>();
	for (const { sql, ms } of sent) {
		const shape = statementShape(sql);
		if (!shape) continue;
		const seen = shapes.get(shape) ?? { times: 0, ms: 0 };
		shapes.set(shape, { times: seen.times + 1, ms: seen.ms + ms });
	}
	return [...shapes]
		.filter(([, { times }]) => times > 2)
		.sort(([, a], [, b]) => b.times - a.times)
		.slice(0, 4)
		.map(([shape, { times, ms }]) => `${times}x ${ms}ms ${shape}`);
}

export function createPostgresStore(
	connectionString: string,
	firstQueryTimingStart?: number,
	connectTimeoutMs = CONNECT_TIMEOUT_MS,
	/** Needed by `db.query.*`; a client without it has only the query builders. */
	relations?: ReturnType<typeof getPostgresRelations>,
) {
	// Per request: Hyperdrive owns pooling. Queries and atomic batches use
	// node-postgres, Cloudflare's recommended Hyperdrive driver, which sends a
	// parameterized query or an AtomicBatch in one round trip; postgres.js 4
	// waited for a Describe of each statement first. The pool connects on first
	// use and discards a client whose connection died: pg.Client marks it
	// non-queryable forever, while the pool checks out a fresh client next.
	const sent: SentStatement[] = [];
	const stats: CoreStoreStats = {
		queries: 0,
		calls: 0,
		statementMs: 0,
		repeated: () => repeatedStatements(sent),
	};
	class CountingPgClient extends pg.Client {
		constructor(config?: pg.ClientConfig) {
			super(config);
			// A dropped connection surfaces on the next query; an unheard 'error'
			// event would otherwise be an uncaught exception.
			this.on("error", () => undefined);
		}
		override query(...args: unknown[]): never {
			// pg.Pool calls this only after acquiring a connected client.
			const signal = currentQuerySignal();
			signal?.throwIfAborted();
			if (firstQueryTimingStart !== undefined && stats.queries === 0)
				stats.firstStatementDispatchedMs = Date.now() - firstQueryTimingStart;
			const config = args[0];
			stats.queries +=
				config instanceof AtomicBatch ? config.statements.length : 1;
			stats.calls += 1;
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
			// This client is checked out for this read. Ending it discards the
			// active statement and any remaining statements on the connection.
			const abort = () => {
				void this.end().catch(() => undefined);
			};
			signal?.addEventListener("abort", abort, { once: true });
			let counted = false;
			const settled = () => {
				signal?.removeEventListener("abort", abort);
				const ms = Date.now() - sentAt;
				if (!counted) {
					counted = true;
					stats.statementMs += ms;
					// A batch is one round trip, so its statements share its time.
					const texts =
						config instanceof AtomicBatch
							? config.statements.map(({ sql }) => sql)
							: [
									typeof config === "string"
										? config
										: ((config as pg.QueryConfig | undefined)?.text ?? ""),
								];
					if (sent.length < SENT_LIMIT)
						for (const sql of texts)
							sent.push({ sql, ms: Math.round(ms / texts.length) });
				}
				if (ms <= (stats.slowestStatementMs ?? -1)) return;
				stats.slowestStatementMs = ms;
				stats.slowestStatement =
					config instanceof AtomicBatch
						? `batch(${config.statements.length}) ${statementShape(config.statements.at(-1)?.sql) ?? ""}`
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
					return signal?.aborted
						? callback(signal.reason)
						: callback(...result);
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
			const [read, values] = args;
			// Only rows as arrays, which is how the query builders ask, are shared.
			if (
				typeof args.at(-1) !== "function" &&
				typeof read === "object" &&
				read &&
				!(read instanceof AtomicBatch) &&
				(read as { rowMode?: string }).rowMode === "array"
			) {
				const { text, values: own, types } = read as pg.QueryArrayConfig;
				return shareRead(
					types === RAW_TYPES ? "raw" : "decoded",
					[{ sql: text, params: values ?? own }],
					() => this.dispatch(...args) as Promise<pg.QueryResult>,
				) as never;
			}
			return this.dispatch(...args);
		}
		private dispatch(...args: unknown[]): never {
			const signal = currentQuerySignal();
			signal?.throwIfAborted();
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
							() => !this.ending && !signal?.aborted,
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
		connectionTimeoutMillis: connectTimeoutMs,
		idleTimeoutMillis: 5_000,
		Client: CountingPgClient,
	});
	// A dead idle client is removed and reported here; the next query opens a
	// fresh connection instead of failing the scope.
	client.on("error", () => undefined);
	client.onHedge = () => {
		stats.connectHedges = (stats.connectHedges ?? 0) + 1;
	};
	const native = drizzle({ client, relations });
	const run: RunAtomicBatch = async (statements) => {
		const signal = currentQuerySignal();
		signal?.throwIfAborted();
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
			return await shareRead("batch", statements, () =>
				client.track(
					queryWithConnectRetry(
						() =>
							client.query(
								new AtomicBatch(statements) as unknown as pg.QueryConfig,
							) as unknown as Promise<BatchResult[]>,
						undefined,
						() => !client.ending && !signal?.aborted,
						false,
					),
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
