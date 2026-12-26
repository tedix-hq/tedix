/**
 * Counts saved rows that name a billing read, inside one object's own store.
 * It has no dependency but the rule itself, so every Worker can use it.
 */
import type { JsonValue } from "../schemas/common";
import { BILLING_FIGURE_TOOLS } from "./billing-figure-tools";
import { withoutQuotedAnswers } from "./quoted-billing-answers";
import { holdsBillingFigure } from "./withheld-billing";

/** The parts of an object's storage that the count reads. */
export interface CountedSql {
	exec(
		query: string,
		...bindings: (string | number)[]
	): {
		toArray(): Record<string, unknown>[];
		raw(): Iterable<unknown[]>;
	};
}
export interface CountedStorage {
	sql: CountedSql;
	kv: {
		list(options?: {
			startAfter?: string;
		}): Iterable<readonly [string, unknown]>;
	};
}

/** Rows of one table that name a billing read. No text of a row leaves a store. */
export interface BillingReadCount {
	table: string;
	/** Rows that name a billing read. */
	rows: number;
	/** Of those, rows that also hold something that reads like a figure. */
	withFigure: number;
	/** Of those, rows where one text quotes the read's answer. */
	quoting: number;
	/** Of those, rows whose quoted answers this count took out. */
	cleaned?: number;
	/** Set when the table could not be read; its counts say nothing then. */
	failed?: true;
}

/** Where the next slice of a store starts: behind this row of this table. */
export interface BillingReadPosition {
	/** Empty at the start of a part. */
	table: string;
	after: string;
	/** Which part, for a store that keeps parts apart. */
	part?: string;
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

export function tableNames(sql: CountedSql) {
	return sql
		.exec(
			`SELECT name FROM sqlite_master WHERE type = 'table'
				AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
		)
		.toArray()
		.map((row) => String(row.name));
}

export const KEY_VALUE = "key-value records";
/** Records that prove what a run was given; only compared, never shown. */
const RUN_PROOFS = "proofs of runs";
const NAMED = new RegExp(BILLING_FIGURE_TOOLS.join("|"));
export const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The rows of a table behind `after`, each with the key to go on from. */
function* tableRows(
	sql: CountedSql,
	table: string,
	after: string | undefined,
): Generator<[key: string, values: unknown[]]> {
	const [shape] = sql
		.exec(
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
	kv: CountedStorage["kv"],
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
	{ sql, kv }: CountedStorage,
	from?: BillingReadPosition,
	/** Gets the rows of a table that quote an answer, once it was read. */
	withhold?: (table: string, keys: string[]) => number,
	/** Key-value records that are counted apart and stay as they are. */
	isRunProof?: (key: string) => boolean,
): BillingReadSlice {
	const tables = tableNames(sql).filter((name) => name !== "withheld_records");
	tables.push(KEY_VALUE);
	const start = from?.table ? tables.indexOf(from.table) : 0;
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
		const total: BillingReadCount = {
			table,
			rows: 0,
			withFigure: 0,
			quoting: 0,
		};
		const proofs: BillingReadCount = {
			table: RUN_PROOFS,
			rows: 0,
			withFigure: 0,
			quoting: 0,
		};
		counts.push(total, proofs);
		const quoting: string[] = [];
		let cut: string | undefined;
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
					const proof = table === KEY_VALUE && isRunProof?.(key);
					const count = proof ? proofs : total;
					count.rows++;
					if (texts.some(holdsBillingFigure)) count.withFigure++;
					// By column: a list would read as one line of text.
					const record: JsonValue = Object.fromEntries(
						texts.map((text, column) => [`column${column}`, parsed(text)]),
					);
					if (withoutQuotedAnswers(record) !== record) {
						count.quoting++;
						if (!proof) quoting.push(key);
					}
				}
				if (left <= 0) {
					cut = key;
					break;
				}
			}
		} catch {
			total.failed = true;
		}
		if (quoting.length && withhold) total.cleaned = withhold(table, quoting);
		if (cut !== undefined) return slice({ table, after: cut });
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

/** One part of a store with rows of its own, such as the storage of one app. */
export interface StorePart {
	id: string;
	/** Leads the name of its tables. */
	name: string;
	read: (
		from?: BillingReadPosition,
	) => BillingReadSlice | Promise<BillingReadSlice>;
}

/** Counts one slice of a store that keeps parts apart, one part at a time. */
export async function countInParts(
	list: readonly StorePart[],
	from?: BillingReadPosition,
): Promise<BillingReadSlice> {
	const parts = [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
	const at = parts.findIndex(({ id }) => id >= (from?.part ?? ""));
	const part = parts[at];
	if (!part) return { counts: [] };
	const slice = await Promise.resolve()
		// A saved place leaves out the name of the first part, which is empty.
		.then(() => part.read((from?.part ?? "") === part.id ? from : undefined))
		.catch((): BillingReadSlice => ({
			counts: [
				{ table: "unread", rows: 0, withFigure: 0, quoting: 0, failed: true },
			],
		}));
	const following = parts[at + 1];
	const next = slice.next
		? { ...slice.next, part: part.id }
		: following && { table: "", after: "", part: following.id };
	return {
		counts: slice.counts.map((count) => ({
			...count,
			table: `${part.name}: ${count.table}`,
		})),
		...(next && { next }),
	};
}

type Unavailable = { error: "unavailable" };

export interface BillingReadPage {
	/** One entry per store read, in the order asked for. */
	stores: Array<{ counts: BillingReadCount[] } | Unavailable>;
	/** The store that is not read to its end yet, and where it goes on. */
	next?: { store: number; from: BillingReadPosition | null };
}

/** Leaves room for one more slice before the caller stops waiting. */
const COUNT_BUDGET_MS = 3_000;

/**
 * Rows that name a billing read, in each of these stores. A large store is
 * read in slices, so its other callers never wait for the whole count.
 */
export async function countInStores<Store>(
	list: readonly Store[],
	from: BillingReadPosition | undefined,
	read: (store: Store, from?: BillingReadPosition) => Promise<BillingReadSlice>,
): Promise<BillingReadPage> {
	const deadline = Date.now() + COUNT_BUDGET_MS;
	const stores: BillingReadPage["stores"] = [];
	for (const [index, store] of list.entries()) {
		const counts: BillingReadCount[] = [];
		let at = index === 0 ? from : undefined;
		do {
			if (Date.now() > deadline)
				return {
					stores: counts.length ? [...stores, { counts }] : stores,
					next: { store: index, from: at ?? null },
				};
			// A release restarts a store once; the second read finds it again.
			const slice = await read(store, at)
				.catch(() => read(store, at))
				.catch(() => null);
			if (!slice) {
				stores.push({ error: "unavailable" });
				counts.length = 0;
				break;
			}
			counts.push(...slice.counts);
			at = slice.next;
			if (!at) stores.push({ counts });
		} while (at);
	}
	return { stores };
}
