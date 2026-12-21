import type {
	CopyTable,
	PgQuery,
} from "../../../scripts/db/core-copy-types.ts";
import type { CoreCopyTable } from "./plan.ts";
import type { ProgressStore } from "./store.ts";

type Row = Record<string, unknown>;
type Scalar = string | number | null;

export const PAGE_SIZE = 500;
/**
 * Smaller pages for tables whose rows run to tens or hundreds of KB, so one
 * page stays far below the Worker's memory and D1's response size.
 */
export const LARGE_ROW_PAGE_SIZES: Record<string, number> = {
	os_output_revisions: 5,
	agent_session_events: 50,
	skill_runs: 50,
	skill_run_artifacts: 100,
	// A 500-row page came to about 145 MB.
	os_gadget_code_blobs: 10,
	// Ticks copying these side by side ran out of Worker memory.
	provider_execution_attempts: 100,
	work_attempt_steps: 100,
	work_agent_sessions: 100,
	external_agent_sessions: 100,
};
export const PAUSE_MS = 250;

export interface CopyPorts {
	/** Read-only D1 access; every call is a SELECT the copy engine issues. */
	readD1(sql: string, params: Scalar[]): Promise<Row[]>;
	/** Postgres target through Hyperdrive (or a test double). */
	query: PgQuery;
	/**
	 * Postgres access for copied pages: triggers and foreign-key checks are off
	 * for these writes, because the copy moves rows (derived tables included)
	 * as D1 holds them, in plan order rather than dependency order.
	 */
	copyQuery?: PgQuery;
	store: ProgressStore;
	/** Test hook: replaces the real timer. */
	wait?: (ms: number) => Promise<unknown>;
}

export const wait = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

export function isD1Overloaded(error: unknown): boolean {
	// D1 refuses or resets for a moment under platform stalls; the same read
	// succeeds later, so these pause the table instead of failing it.
	return /overloaded|was reset|temporarily unavailable/i.test(
		error instanceof Error ? error.message : String(error),
	);
}

export function blankedRead(ports: CopyPorts, table: CoreCopyTable) {
	const blank = table.blank;
	return async (sql: string, params: Scalar[]): Promise<Row[]> => {
		const rows = await ports.readD1(sql, params);
		if (!blank) return rows;
		return rows.map((row) => {
			const copy = { ...row };
			for (const [column, fill] of Object.entries(blank)) copy[column] = fill;
			return copy;
		});
	};
}

/**
 * Event tables copy only their last 90 days (Aaron, 27 Nov 2026). Older rows
 * stay in D1 until a cold tier exists; nothing is dropped. The cutoff is a
 * fixed date so a resume, the verify and the final delta read the same rows.
 */
export const HOT_WINDOW_FROM = "2026-08-29";
export const HOT_WINDOW_TABLES: Record<string, string> = {
	kernel_request_events: "created_at",
	kernel_runtime_events: "created_at",
	tedi_runtime_events: "created_at",
	tedi_usage_events: "created_at",
	widget_events: "created_at",
};
/** Rows before the first hot rowid that the window still reads. */
const HOT_START_MARGIN = 5_000;

/**
 * Finds where the hot window starts with point reads by rowid, instead of a
 * range scan over the time index. Assumes rows are mostly written in time
 * order; the margin and the hot filter cover the stragglers.
 */
export async function hotStartRowid(
	ports: CopyPorts,
	table: string,
	column: string,
	water: number,
	from: string | number = HOT_WINDOW_FROM,
): Promise<number> {
	let low = 0;
	let high = water;
	while (high - low > HOT_START_MARGIN) {
		const mid = Math.floor((low + high) / 2);
		await (ports.wait ?? wait)(PAUSE_MS);
		const rows = await ports.readD1(
			`SELECT ${quoteIdent(column)} AS t FROM ${quoteIdent(table)} WHERE rowid >= ? ORDER BY rowid LIMIT 1`,
			[mid],
		);
		const time = rows[0]?.t;
		if ((typeof time === "string" || typeof time === "number") && time < from)
			low = mid;
		else high = mid;
	}
	return Math.max(0, low - HOT_START_MARGIN);
}

/** Bytes of row JSON one page may hold; four lanes keep several pages in flight. */
const PAGE_BYTES = 2_000_000;

/**
 * Sizes a table's pages from its newest rows, so a table of large rows
 * cannot run the Worker out of memory.
 */
export async function probePageSize(
	ports: CopyPorts,
	table: string,
): Promise<number> {
	await (ports.wait ?? wait)(PAUSE_MS);
	const rows = await ports.readD1(
		`SELECT * FROM ${quoteIdent(table)} ORDER BY rowid DESC LIMIT 5`,
		[],
	);
	if (rows.length === 0) return PAGE_SIZE;
	const perRow = JSON.stringify(rows).length / rows.length;
	return Math.max(1, Math.min(PAGE_SIZE, Math.floor(PAGE_BYTES / perRow)));
}

export async function highWater(
	ports: CopyPorts,
	table: string,
): Promise<number> {
	// Pace the window probe like every other D1 read.
	await (ports.wait ?? wait)(PAUSE_MS);
	const rows = await ports.readD1(
		`SELECT rowid AS r FROM ${quoteIdent(table)} ORDER BY rowid DESC LIMIT 1`,
		[],
	);
	const value = Number(rows[0]?.r ?? 0);
	return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function quoteIdent(name: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(name))
		throw new Error(`Invalid identifier: ${name}`);
	return `"${name}"`;
}

export function asCopyTable(table: CoreCopyTable): CopyTable {
	return {
		table: table.table,
		keys: table.keys,
		columns: table.columns,
		...(table.sourceRowid ? { sourceRowid: table.sourceRowid } : {}),
	};
}
