import type {
	D1Database,
	D1PreparedStatement,
	D1Result,
} from "@cloudflare/workers-types";
import { createLogger } from "@tedix/worker-kit/logger";
import { registerD1BindingKey } from "./d1-binding-key";
import {
	acquireD1,
	beginD1Statement,
	type D1ServingInstance,
	tallyD1Statement,
} from "./d1-ledger";
import { d1SqlShape } from "./d1-sql-shape";
import { logQueryFailure } from "./utils/query-failure";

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

/**
 * `raw()` results carry no meta, and Drizzle selects use `raw()`. One call in
 * this many runs a trivial `SELECT 1` beside it on the same database or session
 * to learn which instance that session reaches.
 */
const RAW_INSTANCE_SAMPLE = 50;
const observed = new WeakMap<object, object>();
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
			sqlShape: d1SqlShape(sql),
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
): Promise<D1ServingInstance | undefined> {
	try {
		return (await database.prepare("SELECT 1").all()).meta as D1ServingInstance;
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
						const ledger = beginD1Statement();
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
							const served = probe
								? await probe
								: (result?.meta as D1ServingInstance);
							release?.();
							tallyD1Statement(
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
					const ledger = batch.length > 0 ? beginD1Statement() : undefined;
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
								tallyD1Statement(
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
