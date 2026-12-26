import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedReads } from "@tedix/api-contract/utils/withheld-billing";
import { tableNames } from "./organization-store-census";

/** Rows of one table that name a billing read. No text of a row leaves a store. */
export interface BillingReadCount {
	table: string;
	/** Rows that name a billing read. */
	rows: number;
	/** Of those, rows where one line quotes the read with its figure. */
	quoting: number;
	/** Set when the table could not be read; its counts say nothing then. */
	failed?: true;
}

/** Where the next slice of a store starts: behind this row of this table. */
export interface BillingReadPosition {
	table: string;
	after: string;
}

export interface BillingReadSlice {
	counts: BillingReadCount[];
	next?: BillingReadPosition;
}

/**
 * How much one call reads before it lets the store's other callers go first.
 * A clock would not do: time stands still in an object that waits for nothing.
 */
const SLICE_CHARS = 4_000_000;
/** What a row costs besides its text. */
const ROW_CHARS = 200;

const KEY_VALUE = "key-value records";
const NAMED = new RegExp(BILLING_FIGURE_TOOLS.join("|"));
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The rows of a table behind `after`, each with the key to go on from. */
function* tableRows(
	sql: SqlStorage,
	table: string,
	after: string | undefined,
): Generator<[key: string, values: unknown[]]> {
	const [shape] = sql
		.exec<{ keyed: number }>(
			"SELECT sql NOT LIKE '%WITHOUT ROWID%' AS keyed FROM sqlite_master WHERE name = ?",
			table,
		)
		.toArray();
	if (shape?.keyed) {
		const rows = sql.exec(
			`SELECT rowid AS slice_key, * FROM ${quoted(table)} WHERE rowid > ? ORDER BY rowid`,
			after === undefined ? Number.MIN_SAFE_INTEGER : Number(after),
		);
		for (const [key, ...values] of rows.raw()) yield [String(key), values];
		return;
	}
	let read = Number(after ?? 0);
	const rows = sql.exec(
		`SELECT * FROM ${quoted(table)} LIMIT -1 OFFSET ?`,
		read,
	);
	for (const values of rows.raw()) yield [String(++read), values];
}

function* keyValueRows(
	kv: SyncKvStorage,
	after: string | undefined,
): Generator<[key: string, values: unknown[]]> {
	for (const [key, value] of kv.list(
		after === undefined ? {} : { startAfter: after },
	))
		yield [key, [key, JSON.stringify(value) ?? ""]];
}

/**
 * Counts one slice of a store: every table and the key-value records, but not
 * the kept originals. Call again with `next` until there is none.
 */
export function countBillingReads(
	{ sql, kv }: Pick<DurableObjectStorage, "sql" | "kv">,
	from?: BillingReadPosition,
): BillingReadSlice {
	const tables = tableNames(sql).filter((name) => name !== "withheld_records");
	tables.push(KEY_VALUE);
	const start = from ? tables.indexOf(from.table) : 0;
	if (start < 0) throw new Error("Unknown table to go on from");
	const counts: BillingReadCount[] = [];
	const slice = (next?: BillingReadPosition): BillingReadSlice => ({
		counts: counts.filter(({ rows, failed }) => rows > 0 || failed),
		...(next ? { next } : {}),
	});
	let left = SLICE_CHARS;
	for (let at = start; at < tables.length; at++) {
		const table = tables[at]!;
		const after = at === start ? from?.after : undefined;
		const total: BillingReadCount = { table, rows: 0, quoting: 0 };
		counts.push(total);
		try {
			for (const [key, values] of table === KEY_VALUE
				? keyValueRows(kv, after)
				: tableRows(sql, table, after)) {
				const texts = values.map((value) =>
					value instanceof ArrayBuffer
						? new TextDecoder().decode(value)
						: String(value ?? ""),
				);
				left -= ROW_CHARS;
				for (const text of texts) left -= text.length;
				if (texts.some((text) => NAMED.test(text))) {
					total.rows++;
					// By column: a list would read as one line of text.
					const record: JsonValue = Object.fromEntries(
						texts.map((text, column) => [`column${column}`, parsed(text)]),
					);
					if (withoutQuotedReads(record) !== record) total.quoting++;
				}
				if (left <= 0) return slice({ table, after: key });
			}
		} catch {
			total.failed = true;
		}
	}
	return slice();
}

function parsed(text: string): JsonValue {
	if (!/^\s*[[{]/.test(text)) return text;
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return text;
	}
}
