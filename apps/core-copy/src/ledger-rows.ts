import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import { planTable } from "./plan.ts";
import { replayStatement, type D1Statement } from "./replay.ts";

/**
 * The deletion ledger tables (DELETION_LEDGER_STORE). Their Postgres rows can
 * be read back page by page, so the switch can be checked per organization
 * in both directions and a rollback can copy rows written on Postgres back
 * to D1.
 */
export const LEDGER_TABLES = [
	"deletion_inventory_sources",
	"workspace_deletion_receipts",
	"organization_storage_deletions",
	"organization_storage_writes",
	"organization_storage_receipts",
	"identity_routing_cache_keys",
] as const;

type Row = Record<string, unknown>;
export type LedgerRows = Record<string, Row[]>;

export interface LedgerRowsPage {
	table: string;
	rows: Row[];
	/** Key values of the last row; pass as `after` for the next page. Null at the end. */
	next: Row | null;
}

/** GET /ledger-rows: one keyset page of a ledger table, ordered by its key. */
export async function readLedgerRows(
	query: PgQuery,
	table: string,
	options: { after?: Row | null; limit?: number } = {},
): Promise<LedgerRowsPage> {
	const entry = (LEDGER_TABLES as readonly string[]).includes(table)
		? planTable(table)
		: undefined;
	if (!entry) throw new Error(`Unknown ledger table: ${table}`);
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 500), 1), 500);
	const keys = entry.keys.map((key) => `"${key}"`);
	const params: unknown[] = [];
	let where = "";
	if (options.after) {
		for (const key of entry.keys) {
			const value = options.after[key];
			if (value === undefined || value === null)
				throw new Error(`Ledger cursor is missing ${key}`);
			params.push(value);
		}
		where = `WHERE (${keys.join(", ")}) > (${params.map((_, i) => `$${i + 1}`).join(", ")})`;
	}
	params.push(limit);
	const result = await query(
		`SELECT to_jsonb(t) AS row FROM "${table}" AS t ${where} ORDER BY ${keys.join(", ")} LIMIT $${params.length}`,
		params,
	);
	const rows = result.rows.map(
		({ row }) => (typeof row === "string" ? JSON.parse(row) : row) as Row,
	);
	const last = rows.at(-1);
	return {
		table,
		rows,
		next:
			last && rows.length === limit
				? Object.fromEntries(entry.keys.map((key) => [key, last[key]]))
				: null,
	};
}

/** Reads every page of every ledger table from a /ledger-rows reader. */
export async function readAllLedgerRows(
	page: (table: string, after: Row | null) => Promise<LedgerRowsPage>,
): Promise<LedgerRows> {
	const all: LedgerRows = {};
	for (const table of LEDGER_TABLES) {
		const rows: Row[] = [];
		let after: Row | null = null;
		do {
			const result = await page(table, after);
			rows.push(...result.rows);
			after = result.next;
		} while (after);
		all[table] = rows;
	}
	return all;
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Row)[key])}`)
			.join(",")}}`;
	return JSON.stringify(value ?? null);
}

/** Plan columns only, JSON columns parsed, so D1 and Postgres rows compare. */
function comparable(table: string, row: Row): Row {
	const entry = planTable(table)!;
	return Object.fromEntries(
		Object.entries(entry.columns).map(([column, kind]) => {
			const value = row[column];
			if (kind === "json" && typeof value === "string")
				return [column, JSON.parse(value)];
			if (typeof value === "bigint") return [column, Number(value)];
			return [column, value ?? null];
		}),
	);
}

export interface TableParity {
	table: string;
	d1Rows: number;
	postgresRows: number;
	organizations: number;
	missingOnPostgres: string[];
	extraOnPostgres: string[];
	differing: string[];
}

/** Parity of two row sets per table, keyed by the copy key (organization included). */
export function ledgerParity(
	d1: LedgerRows,
	postgres: LedgerRows,
): TableParity[] {
	return LEDGER_TABLES.map((table) => {
		const entry = planTable(table)!;
		const index = (rows: Row[]) =>
			new Map(
				rows.map((row) => {
					const value = comparable(table, row);
					return [canonical(entry.keys.map((key) => value[key])), value];
				}),
			);
		const left = index(d1[table] ?? []);
		const right = index(postgres[table] ?? []);
		return {
			table,
			d1Rows: left.size,
			postgresRows: right.size,
			organizations: new Set(
				[...left.values(), ...right.values()].map((row) =>
					String(row.organization_id),
				),
			).size,
			missingOnPostgres: [...left.keys()].filter((key) => !right.has(key)),
			extraOnPostgres: [...right.keys()].filter((key) => !left.has(key)),
			differing: [...left.entries()]
				.filter(
					([key, row]) =>
						right.has(key) && canonical(row) !== canonical(right.get(key)),
				)
				.map(([key]) => key),
		};
	});
}

/** D1 upserts that put every Postgres ledger row back, Postgres winning. */
export function rollbackStatements(postgres: LedgerRows): D1Statement[] {
	return LEDGER_TABLES.flatMap((table) =>
		(postgres[table] ?? []).map((row) =>
			replayStatement(planTable(table)!, "INSERT", row),
		),
	);
}

function sqliteLiteral(value: string | number | null): string {
	if (value === null) return "NULL";
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("Non-finite number");
		return String(value);
	}
	return `'${value.replaceAll("'", "''")}'`;
}

/** Inlines bound values for a transport that sends SQL text only. */
export function inlineStatement({ sql, params }: D1Statement): string {
	let index = 0;
	const text = sql.replace(/\?/g, () => sqliteLiteral(params[index++] ?? null));
	if (index !== params.length)
		throw new Error("Statement parameter count mismatch");
	return text;
}
