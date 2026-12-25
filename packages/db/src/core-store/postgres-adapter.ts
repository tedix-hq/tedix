import { sql, type SQLWrapper } from "drizzle-orm";
import type { PgDialect } from "drizzle-orm/pg-core";
import { QueryPromise } from "drizzle-orm/query-promise";
import type { DbClient } from "../client";
import { postgresBatch, type BatchResult, type RunAtomicBatch } from "./batch";
import { registerCoreStore } from "./client-kind";

/** Bind native Pg builders to the shared query surface, with one atomic batch adapter. */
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
	registerCoreStore(native, "postgres");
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
