import {
	and,
	eq,
	getColumns,
	gt,
	inArray,
	lt,
	or,
	type SQL,
} from "drizzle-orm";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { EventLedgerSpec } from "./policy";

export const PAGE_ROWS = 100;

export type Row = Record<string, unknown>;
export type Cursor = { at: string; id: string };

export interface EventLedgerPageScope {
	organizationId: string;
	/** Exclusive UTC day (`YYYY-MM-DD`); compares safely with ISO and SQL timestamps. */
	before: string;
	after?: Cursor;
}

export function columns(table: object): Record<string, AnySQLiteColumn> {
	return getColumns(table as SQLiteTable) as Record<string, AnySQLiteColumn>;
}

export function pagePredicate(
	c: Record<string, AnySQLiteColumn>,
	spec: EventLedgerSpec,
	scope: EventLedgerPageScope,
): SQL {
	const age = c[spec.age]!;
	const id = c.id!;
	const cursor = scope.after;
	return and(
		eq(c[spec.organization]!, scope.organizationId),
		lt(age, scope.before),
		spec.terminal
			? // bound-params: terminal statuses are a fixed constant in EVENT_LEDGER_TABLES.
				inArray(c[spec.terminal.column]!, [...spec.terminal.values])
			: undefined,
		cursor
			? or(gt(age, cursor.at), and(eq(age, cursor.at), gt(id, cursor.id)))
			: undefined,
	)!;
}

export function key(spec: EventLedgerSpec, row: Row): Cursor {
	return { at: String(row[spec.age]), id: String(row.id) };
}

function compareKeys(a: Cursor, b: Cursor): number {
	if (a.at !== b.at) return a.at < b.at ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function rowsPerInsert(table: SQLiteTable): number {
	return Math.max(1, Math.floor(90 / Object.keys(columns(table)).length));
}

/**
 * Merge sorted pages from several stores and keep the first `PAGE_ROWS`
 * distinct keys. Each store returned its smallest keys after the cursor, so
 * every row at or below the page boundary is present.
 */
export function mergePage(
	spec: EventLedgerSpec,
	pages: Row[][],
): { keys: Cursor[]; next: Cursor | null } {
	const seen = new Map<string, Cursor>();
	for (const page of pages)
		for (const row of page) seen.set(String(row.id), key(spec, row));
	const keys = [...seen.values()].sort(compareKeys).slice(0, PAGE_ROWS);
	const more =
		seen.size > PAGE_ROWS || pages.some((page) => page.length >= PAGE_ROWS);
	return { keys, next: more ? (keys.at(-1) ?? null) : null };
}

export function inPage(
	spec: EventLedgerSpec,
	rows: Row[],
	keys: Cursor[],
): Row[] {
	const last = keys.at(-1);
	return last
		? rows.filter((row) => compareKeys(key(spec, row), last) <= 0)
		: [];
}
