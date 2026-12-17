/**
 * Event ledger staging: verified copies of append-only core history in
 * LOGS_DB, a per-organization parity report and a restore path back to core.
 *
 * Core keeps every source row; nothing here deletes. A row past its table's
 * keep floor is copied for one selected organization, read back from every
 * bound partition and compared column by column. Parity pages merge core and
 * all partitions in (age, id) order and report counts plus an order-free
 * content digest per side. Restore inserts logs rows that core lacks, never
 * overwrites a core row, and reports rows a core uniqueness guard rejected.
 */

import {
	and,
	asc,
	eq,
	getColumns,
	gt,
	inArray,
	lt,
	or,
	type SQL,
} from "drizzle-orm";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type {
	EventLedgerParityTotals,
	EventLedgerTable,
} from "@tedix/api-contract/schemas/event-ledger-archive";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { skillUsageEvents } from "../schema/cognitive";
import { tediArtifactContributionReceipts } from "../schema/cognitive-runtime";
import { tediCronExecutions } from "../schema/cron-executions";
import { externalAgentWorkloadTokenUses } from "../schema/external-agent-identity";
import { providerEventDeliveries } from "../schema/provider-events";
import {
	machineProviderProbeResults,
	providerProbeReceipts,
	providerProbeResults,
} from "../schema/provider-probe-receipts";
import { tediEmailEvents } from "../schema/tedi-email";
import { chunkForBoundParams } from "../utils/batch";

/** Ownerless system policy naming the one organization the pilot may copy or restore. */
export const EVENT_LEDGER_PILOT_POLICY = "event-ledger-archive-pilot";

const PAGE_ROWS = 100;

export interface EventLedgerSpec {
	table: SQLiteTable;
	/** Property keys on the Drizzle table. */
	organization: string;
	age: string;
	/** Proposed core keep floor in days; the owning area confirms it before any delete. */
	floorDays: number;
	/** Only these values of this column are final and may be copied. */
	terminal?: { column: string; values: readonly string[] };
}

/**
 * Floors: probe and workload rows are inert after expiry, so 30 days covers
 * owner review and the replay guard (`issuer`, `jti`) past token lifetime.
 * Usage, cron, email and contribution receipts keep 90 days for their
 * windowed readers and duplicate guards.
 */
export const EVENT_LEDGER_TABLES: Readonly<
	Record<EventLedgerTable, EventLedgerSpec>
> = Object.freeze({
	external_agent_workload_token_uses: {
		table: externalAgentWorkloadTokenUses,
		organization: "organizationId",
		age: "tokenExpiresAt",
		floorDays: 30,
	},
	machine_provider_probe_results: {
		table: machineProviderProbeResults,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_probe_receipts: {
		table: providerProbeReceipts,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_probe_results: {
		table: providerProbeResults,
		organization: "organizationId",
		age: "expiresAt",
		floorDays: 30,
	},
	provider_event_deliveries: {
		table: providerEventDeliveries,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 30,
		terminal: { column: "status", values: ["sent", "discarded"] },
	},
	skill_usage_events: {
		table: skillUsageEvents,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
	tedi_artifact_contribution_receipts: {
		table: tediArtifactContributionReceipts,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
	tedi_cron_executions: {
		table: tediCronExecutions,
		organization: "orgId",
		age: "startedAt",
		floorDays: 90,
		terminal: { column: "status", values: ["success", "failure"] },
	},
	tedi_email_events: {
		table: tediEmailEvents,
		organization: "organizationId",
		age: "createdAt",
		floorDays: 90,
	},
});

export class EventLedgerArchiveError extends Error {}

type Row = Record<string, unknown>;
type Cursor = { at: string; id: string };

export interface EventLedgerScope {
	table: EventLedgerTable;
	organizationId: string;
	/** Exclusive UTC day (`YYYY-MM-DD`); compares safely with ISO and SQL timestamps. */
	before: string;
	after?: Cursor;
}

/** The latest day a copy may use, or null when `before` respects the floor. */
export function eventLedgerCutoffProblem(
	table: EventLedgerTable,
	before: string,
	now: Date,
): string | null {
	const latest = new Date(
		now.getTime() - EVENT_LEDGER_TABLES[table].floorDays * 86_400_000,
	)
		.toISOString()
		.slice(0, 10);
	return before > latest ? `before must be on or before ${latest}` : null;
}

function columns(table: object): Record<string, AnySQLiteColumn> {
	return getColumns(table as SQLiteTable) as Record<string, AnySQLiteColumn>;
}

function where(table: object, scope: EventLedgerScope): SQL {
	const spec = EVENT_LEDGER_TABLES[scope.table];
	const c = columns(table);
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

async function readPage(
	db: DbQueryClient,
	table: object,
	scope: EventLedgerScope,
	limit = PAGE_ROWS,
): Promise<Row[]> {
	const spec = EVENT_LEDGER_TABLES[scope.table];
	const c = columns(table);
	return (await db
		.select()
		.from(table as SQLiteTable)
		.where(where(table, scope))
		.orderBy(asc(c[spec.age]!), asc(c.id!))
		.limit(limit)) as Row[];
}

async function readIds(
	db: DbQueryClient,
	table: object,
	scope: EventLedgerScope,
	ids: string[],
): Promise<Row[]> {
	const rows: Row[] = [];
	for (const batch of chunkForBoundParams(ids, 80))
		rows.push(
			...((await db
				.select()
				.from(table as SQLiteTable)
				// bound-params: at most 80 ids plus the organization.
				// Lookup by primary key; the organization keeps it tenant-scoped.
				.where(
					and(
						inArray(columns(table).id!, batch),
						eq(
							columns(table)[EVENT_LEDGER_TABLES[scope.table].organization]!,
							scope.organizationId,
						),
					),
				)) as Row[]),
		);
	return rows;
}

/** Key-order-independent form, because Postgres JSON may reorder object keys. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, v) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: v,
	);
}

function key(spec: EventLedgerSpec, row: Row): Cursor {
	return { at: String(row[spec.age]), id: String(row.id) };
}

function compareKeys(a: Cursor, b: Cursor): number {
	if (a.at !== b.at) return a.at < b.at ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function rowsPerInsert(table: SQLiteTable): number {
	return Math.max(1, Math.floor(90 / Object.keys(columns(table)).length));
}

/**
 * Merge sorted pages from several stores and keep the first `PAGE_ROWS`
 * distinct keys. Each store returned its smallest keys after the cursor, so
 * every row at or below the page boundary is present.
 */
function mergePage(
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

export interface EventLedgerCopyResult {
	verifiedRows: number;
	next: Cursor | null;
}

/**
 * Copy one verified page for one organization. Ids already held by a
 * historical partition are verified there instead of written again.
 */
export async function copyEventLedgerPage(
	core: DbQueryClient,
	logs: DbQueryClient,
	historical: readonly DbQueryClient[],
	scope: EventLedgerScope,
): Promise<EventLedgerCopyResult> {
	const spec = EVENT_LEDGER_TABLES[scope.table];
	const source = coreTable(core, spec.table);
	const rows = await readPage(core, source, scope, PAGE_ROWS + 1);
	const page = rows.slice(0, PAGE_ROWS);
	for (const batch of chunkForBoundParams(page, rowsPerInsert(spec.table))) {
		const ids = batch.map((row) => String(row.id));
		const elsewhere = new Set<string>();
		for (const partition of historical)
			for (const row of await readIds(partition, spec.table, scope, ids))
				elsewhere.add(String(row.id));
		const toWrite = batch.filter((row) => !elsewhere.has(String(row.id)));
		if (toWrite.length)
			await logs.insert(spec.table).values(toWrite).onConflictDoNothing();
		const archived = new Set<string>();
		for (const store of [logs, ...historical]) {
			for (const copy of await readIds(store, spec.table, scope, ids)) {
				const original = batch.find((row) => row.id === copy.id);
				if (canonical(copy) !== canonical(original))
					throw new EventLedgerArchiveError(
						`An archived ${scope.table} row differs from core`,
					);
				archived.add(String(copy.id));
			}
		}
		if (archived.size !== ids.length)
			throw new EventLedgerArchiveError(
				`A ${scope.table} row is missing after the copy`,
			);
	}
	const last = page.at(-1);
	return {
		verifiedRows: page.length,
		next: rows.length > page.length && last ? key(spec, last) : null,
	};
}

const EMPTY_TOTALS: EventLedgerParityTotals = {
	coreRows: 0,
	logsRows: 0,
	missingInLogs: 0,
	missingInCore: 0,
	divergentRows: 0,
	coreDigest: "0".repeat(64),
	logsDigest: "0".repeat(64),
};

const DIGEST_MODULUS = 1n << 256n;

async function rowDigest(row: Row): Promise<bigint> {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical(row)),
	);
	return BigInt(
		`0x${[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
	);
}

function addDigest(hex: string, value: bigint): string {
	return ((BigInt(`0x${hex}`) + value) % DIGEST_MODULUS)
		.toString(16)
		.padStart(64, "0");
}

function inPage(spec: EventLedgerSpec, rows: Row[], keys: Cursor[]): Row[] {
	const last = keys.at(-1);
	return last
		? rows.filter((row) => compareKeys(key(spec, row), last) <= 0)
		: [];
}

/** Rows by id across partitions; two partitions holding different versions count as divergent. */
function logsById(rows: Row[][]): {
	byId: Map<string, Row>;
	split: Set<string>;
} {
	const byId = new Map<string, Row>();
	const split = new Set<string>();
	for (const page of rows)
		for (const row of page) {
			const id = String(row.id);
			const held = byId.get(id);
			if (held && canonical(held) !== canonical(row)) split.add(id);
			if (!held) byId.set(id, row);
		}
	return { byId, split };
}

export interface EventLedgerParityResult {
	page: EventLedgerParityTotals;
	totals: EventLedgerParityTotals;
	next: Cursor | null;
}

/**
 * One parity page for one organization and table. Pass `totals` back as
 * `carry` with `next` as `after`; when `next` is null, `totals` covers every
 * row before the cutoff. The digest is the sum of per-row SHA-256 values
 * modulo 2^256, so it does not depend on page boundaries or partitions.
 */
export async function readEventLedgerParity(
	core: DbQueryClient,
	partitions: readonly DbQueryClient[],
	scope: EventLedgerScope,
	carry: EventLedgerParityTotals = EMPTY_TOTALS,
): Promise<EventLedgerParityResult> {
	const spec = EVENT_LEDGER_TABLES[scope.table];
	const corePage = await readPage(core, coreTable(core, spec.table), scope);
	const logPages = await Promise.all(
		partitions.map((partition) => readPage(partition, spec.table, scope)),
	);
	const { keys, next } = mergePage(spec, [corePage, ...logPages]);
	const coreRows = inPage(spec, corePage, keys);
	const { byId: logs, split } = logsById(
		logPages.map((page) => inPage(spec, page, keys)),
	);
	const page = { ...EMPTY_TOTALS };
	const coreIds = new Set<string>();
	for (const row of coreRows) {
		const id = String(row.id);
		coreIds.add(id);
		page.coreRows += 1;
		page.coreDigest = addDigest(page.coreDigest, await rowDigest(row));
		const copy = logs.get(id);
		if (!copy) page.missingInLogs += 1;
		else if (split.has(id) || canonical(copy) !== canonical(row))
			page.divergentRows += 1;
	}
	for (const [id, row] of logs) {
		page.logsRows += 1;
		page.logsDigest = addDigest(page.logsDigest, await rowDigest(row));
		if (!coreIds.has(id)) page.missingInCore += 1;
	}
	return {
		page,
		totals: {
			coreRows: carry.coreRows + page.coreRows,
			logsRows: carry.logsRows + page.logsRows,
			missingInLogs: carry.missingInLogs + page.missingInLogs,
			missingInCore: carry.missingInCore + page.missingInCore,
			divergentRows: carry.divergentRows + page.divergentRows,
			coreDigest: addDigest(carry.coreDigest, BigInt(`0x${page.coreDigest}`)),
			logsDigest: addDigest(carry.logsDigest, BigInt(`0x${page.logsDigest}`)),
		},
		next,
	};
}

export interface EventLedgerRestoreResult {
	dryRun: boolean;
	/** Logs rows core lacks; inserted unless this is a dry run. */
	restoredRows: number;
	alreadyInCore: number;
	/** Core holds a different version; core is never overwritten. */
	divergentRows: number;
	/** A core uniqueness guard (for example a replay key) kept another row. */
	conflictedRows: number;
	next: Cursor | null;
}

/**
 * Restore one page of logs rows into core for one organization. Only ids core
 * lacks are inserted, with conflict-do-nothing, and each is read back.
 */
export async function restoreEventLedgerPage(
	core: DbQueryClient,
	partitions: readonly DbQueryClient[],
	scope: EventLedgerScope,
	dryRun: boolean,
): Promise<EventLedgerRestoreResult> {
	const spec = EVENT_LEDGER_TABLES[scope.table];
	const target = coreTable(core, spec.table);
	const logPages = await Promise.all(
		partitions.map((partition) => readPage(partition, spec.table, scope)),
	);
	const { keys, next } = mergePage(spec, logPages);
	const { byId: logs, split } = logsById(
		logPages.map((page) => inPage(spec, page, keys)),
	);
	if (split.size)
		throw new EventLedgerArchiveError(
			`Logs partitions hold different versions of a ${scope.table} row`,
		);
	const ids = [...logs.keys()];
	const present = new Map(
		(await readIds(core, target, scope, ids)).map((row) => [
			String(row.id),
			row,
		]),
	);
	const result: EventLedgerRestoreResult = {
		dryRun,
		restoredRows: 0,
		alreadyInCore: 0,
		divergentRows: 0,
		conflictedRows: 0,
		next,
	};
	const missing: Row[] = [];
	for (const [id, row] of logs) {
		const held = present.get(id);
		if (!held) missing.push(row);
		else if (canonical(held) !== canonical(row)) result.divergentRows += 1;
		else result.alreadyInCore += 1;
	}
	if (dryRun) return { ...result, restoredRows: missing.length };
	for (const batch of chunkForBoundParams(missing, rowsPerInsert(spec.table)))
		await core.insert(target).values(batch).onConflictDoNothing();
	const landed = new Map(
		(
			await readIds(
				core,
				target,
				scope,
				missing.map((row) => String(row.id)),
			)
		).map((row) => [String(row.id), row]),
	);
	for (const row of missing) {
		const restored = landed.get(String(row.id));
		if (!restored) result.conflictedRows += 1;
		else if (canonical(restored) !== canonical(row))
			throw new EventLedgerArchiveError(
				`A restored ${scope.table} row differs from its logs copy`,
			);
		else result.restoredRows += 1;
	}
	return result;
}
