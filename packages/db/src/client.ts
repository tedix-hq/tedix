/**
 * Database Client Factory
 * Creates Drizzle ORM instances for Cloudflare D1
 */

import { drizzle } from "drizzle-orm/d1";
import {
	type D1SessionConstraint,
	registerD1ClientFactory,
} from "./d1-client-factory";
import * as schema from "./schema/index";
import { getD1Relations } from "./schema/relations";
import { registerD1BindingKey } from "./d1-binding-key";
import { observeD1 } from "./slow-query";

export function createDbClient(d1: D1Database) {
	return drizzle(observeD1(d1), { relations: getD1Relations() });
}

/**
 * Runs a read on any D1 instance, including a read replica, so it keeps
 * answering while the primary stalls. An empty answer or an error is read
 * again on the primary: a replica may not have a row written moments ago.
 * Use it only for reads where a slightly old row is harmless (routing,
 * names, configuration), never for access or balance checks.
 */
export async function readReplicaFirst<T>(
	d1: D1Database,
	read: (db: Pick<D1Database, "prepare" | "batch">) => Promise<T>,
): Promise<T> {
	try {
		const value = await read(
			observeD1(d1.withSession("first-unconstrained"), d1),
		);
		if (value !== null && value !== undefined) return value;
	} catch {
		// Fall through to the primary.
	}
	return read(d1);
}

export type DbClient = ReturnType<typeof createDbClient>;

/**
 * The D1 surface a query module may reach for through `db.$client`.
 *
 * Deliberately narrower than `D1Database`: a `D1DatabaseSession` provides
 * `prepare` and `batch` but not `exec`, `dump`, or `withSession`. Typing the
 * escape hatch as only what callers actually need is what lets the same query
 * modules run against either a database or a session.
 */
export type D1Executor = Pick<D1Database, "prepare" | "batch">;

export interface DbSession {
	metrics: {
		queries: number;
		rowsRead: number;
		rowsWritten: number;
		withoutMeta: number;
	};
	/** Drizzle client bound to the session. Use this for every query in the request. */
	db: DbClient;
	/**
	 * The bookmark to return to the caller, or null before any query has run.
	 * Echo it on the response so the caller's next request can resume from here.
	 */
	getBookmark(): string | null;
}

/**
 * Open one D1 session per request and bind Drizzle to it.
 *
 * D1 read replication routes reads to the nearest replica while writes always go
 * to the primary. The workload here is heavily read-skewed — ~532k reads against
 * ~47k writes per day, 1.25B rows read — and the primary sits in a single region,
 * so a Worker in another continent currently pays a cross-region round trip for
 * every read.
 *
 * A *session* is what makes that safe. Within one session D1 guarantees
 * sequential consistency: read-your-own-writes and monotonic reads. So a request
 * that writes and then reads sees its own write even though reads may be served
 * by a replica, with no per-query reasoning required. Correctness comes from
 * using ONE session for the whole request, not from classifying each query.
 *
 * Across requests, pass the previous response's bookmark back in
 * `D1_BOOKMARK_HEADER` to extend that guarantee; a caller that sends no bookmark
 * gets `constraint` (default `first-unconstrained`) and may observe data up to
 * the replication lag stale — sub-second, but not zero.
 *
 * Safe to adopt before replication is enabled: with `read_replication.mode`
 * disabled, sessions still work and every query goes to the primary, so this is
 * a behavioural no-op until the database setting is flipped.
 *
 * @example
 * const session = createDbSession(env.LOGS_DB, request.headers.get(D1_BOOKMARK_HEADER));
 * // ... use session.db for every query in this request ...
 * response.headers.set(D1_BOOKMARK_HEADER, session.getBookmark() ?? "");
 */
export function createDbSession(
	d1: D1Database,
	bookmark?: string | null,
	constraint: D1SessionConstraint = "first-unconstrained",
): DbSession {
	// A bookmark is strictly more specific than a constraint — prefer it when the
	// caller supplied one, so the session resumes rather than restarting.
	const session = observeD1(d1.withSession(bookmark?.trim() || constraint), d1);
	const metrics = { queries: 0, rowsRead: 0, rowsWritten: 0, withoutMeta: 0 };
	const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
	const record = (result: D1Result) => {
		if (
			typeof result.meta.rows_read !== "number" ||
			typeof result.meta.rows_written !== "number"
		)
			metrics.withoutMeta++;
		metrics.rowsRead += result.meta.rows_read ?? 0;
		metrics.rowsWritten += result.meta.rows_written ?? 0;
	};
	const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
		const proxy = new Proxy(statement, {
			get(target, key) {
				if (key === "bind")
					return (...values: unknown[]) => wrap(target.bind(...values));
				if (["raw", "first", "all", "run"].includes(String(key)))
					return async (...args: unknown[]) => {
						metrics.queries++;
						// D1 raw/first omit meta. Never report their unknown row cost as zero.
						const hasMeta = key === "all" || key === "run";
						if (!hasMeta) metrics.withoutMeta++;
						try {
							const result = await Reflect.apply(
								Reflect.get(target, key),
								target,
								args,
							);
							if (hasMeta) record(result as D1Result);
							return result;
						} catch (error) {
							if (hasMeta) metrics.withoutMeta++;
							throw error;
						}
					};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		statements.set(proxy, statement);
		return proxy;
	};
	const measured = new Proxy(session, {
		get(target, key) {
			if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
			if (key === "batch")
				return async (batch: D1PreparedStatement[]) => {
					metrics.queries += batch.length;
					try {
						const results = await target.batch(
							batch.map((statement) => statements.get(statement) ?? statement),
						);
						results.forEach(record);
						return results;
					} catch (error) {
						metrics.withoutMeta += batch.length;
						throw error;
					}
				};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	registerD1BindingKey(measured, d1);
	return {
		metrics,
		// Cast is confined to the `$client` escape hatch: a session-backed Drizzle
		// instance has an identical query surface, and `$client` narrows from
		// D1Database to D1DatabaseSession. Callers that reach for it take
		// `D1Executor`, which both satisfy.
		db: drizzle(measured, {
			relations: getD1Relations(),
		}) as unknown as DbClient,
		getBookmark: () => session.getBookmark() ?? null,
	};
}

registerD1ClientFactory({ createDbClient, createDbSession });

export { schema };
