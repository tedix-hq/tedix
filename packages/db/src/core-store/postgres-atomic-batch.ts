import pg from "pg";
// @ts-expect-error pg ships no types for the serializer its own queries use.
import pgUtils from "pg/lib/utils.js";
import type { BatchResult } from "./batch";
import { RAW_TYPES } from "./postgres-types";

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
