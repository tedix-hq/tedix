import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getColumns, sql, StringChunk, type SQL } from "drizzle-orm";
import { alias, pgTable, text } from "drizzle-orm/pg-core";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	retentionPartitionBoundLiteral,
	retentionPartitionMonth,
	retentionPartitionName,
	type RetentionPartitionSpec,
} from "../schema-pg/retention-partitions";
import {
	logArchiveRemovalBlocker,
	type LogArchivePartition,
} from "../utils/log-archive";
import type { ParquetColumnSpec } from "../utils/parquet-schema";
import {
	D1_RETENTION_PAGE_ROWS,
	D1RetentionPolicyCutoff,
	D1RetentionTableSpec,
} from "./d1-retention";
import { D1RetentionCursor, D1RetentionRow } from "./d1-retention-rows";

// ============================================================================
// Postgres monthly partition lifecycle (archive-then-DROP PARTITION)
// ============================================================================

const PG_PARTITION_IDENT = /^[a-z_][a-z0-9_]*$/;

const PG_BOUND_EXPR = /FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)/i;

const pgClass = pgTable("pg_class", {
	oid: text("oid").notNull(),
	relname: text("relname").notNull(),
	relnamespace: text("relnamespace").notNull(),
	relkind: text("relkind").notNull(),
	relpartbound: text("relpartbound"),
});

const pgNamespace = pgTable("pg_namespace", {
	oid: text("oid").notNull(),
	nspname: text("nspname").notNull(),
});

const pgInherits = pgTable("pg_inherits", {
	inhparent: text("inhparent").notNull(),
	inhrelid: text("inhrelid").notNull(),
});

export interface PgRetentionPartitionInfo {
	/** Physical child partition table name (e.g. `audit_events_2026_11`). */
	name: string;
	/** Canonical `YYYY-MM` month derived from the partition lower bound. */
	month: string;
	/** Inclusive lower bound (`YYYY-MM-DD` for text, ISO UTC for timestamp). */
	from: string;
	/** Exclusive upper bound (`YYYY-MM-DD` for text, ISO UTC for timestamp). */
	to: string;
}

function assertPgPartitionIdent(name: string): string {
	if (!PG_PARTITION_IDENT.test(name))
		throw new Error(`Invalid Postgres partition identifier: ${name}`);
	return name;
}

function normalizeBound(spec: RetentionPartitionSpec, raw: string): string {
	if (spec.boundType === "timestamp") {
		const parsed = new Date(raw);
		if (!Number.isFinite(parsed.getTime()))
			throw new Error(`Invalid Postgres timestamp partition bound: ${raw}`);
		return parsed.toISOString();
	}
	return raw;
}

/** Return `[currentMonth, ...next monthsAhead]` in UTC `YYYY-MM` form. */
export function upcomingRetentionMonths(now: Date, monthsAhead = 2): string[] {
	const months: string[] = [];
	const year = now.getUTCFullYear();
	const monthIndex = now.getUTCMonth();
	for (let offset = 0; offset <= monthsAhead; offset++) {
		const d = new Date(Date.UTC(year, monthIndex + offset, 1));
		months.push(
			`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
		);
	}
	return months;
}

/** Build flat Parquet column specs for a retention table (excluding generated columns). */
export function parquetColumnsForRetentionTable(
	tableSpec: D1RetentionTableSpec,
): ParquetColumnSpec[] {
	const columns = Object.values(
		getColumns(tableSpec.table),
	) as AnySQLiteColumn[];
	return columns
		.filter((col) => !col.generated)
		.map((col) => {
			if (col.dataType === "object date" || col.dataType === "boolean")
				return { name: col.name, type: "int64" };
			if (col.dataType === "number" || col.dataType === "bigint")
				return { name: col.name, type: "double" };
			return { name: col.name, type: "string" };
		});
}

/** Convert a decoded raw Parquet row back into its Drizzle camelCase row shape. */
export function hydrateRetentionArchiveRow(
	tableSpec: D1RetentionTableSpec,
	raw: Record<string, JsonValue>,
): Record<string, unknown> {
	const entries = Object.entries(getColumns(tableSpec.table)) as Array<
		[string, AnySQLiteColumn]
	>;
	const hydrated: Record<string, unknown> = {};
	for (const [propKey, col] of entries) {
		if (col.generated) {
			hydrated[propKey] = null;
			continue;
		}
		const val = raw[col.name] ?? null;
		if (val === null || val === undefined) {
			hydrated[propKey] = null;
			continue;
		}
		if (col.dataType === "object date") {
			hydrated[propKey] = new Date(Number(val) * 1000);
		} else if (col.dataType === "object json") {
			hydrated[propKey] = typeof val === "string" ? JSON.parse(val) : val;
		} else if (col.dataType === "boolean") {
			hydrated[propKey] = Boolean(val);
		} else if (col.dataType.startsWith("number ")) {
			// Parquet v1 can store Drizzle's tagged numeric columns as strings.
			hydrated[propKey] = Number(val);
		} else {
			hydrated[propKey] = val;
		}
	}
	return hydrated;
}

/** True when `tableName` is a declaratively partitioned Postgres table (`relkind = 'p'`). */
export async function isPgPartitionedTable(
	db: DbQueryClient,
	tableName: string,
): Promise<boolean> {
	if (coreStore(db) !== "postgres") return false;
	const rows = await db
		.select({ partitioned: sql<number>`1`.as("partitioned") })
		.from(pgClass as unknown as SQLiteTable)
		.innerJoin(
			pgNamespace as unknown as SQLiteTable,
			sql`${pgNamespace.oid} = ${pgClass.relnamespace}`,
		)
		.where(
			sql`${pgNamespace.nspname} = current_schema() AND ${pgClass.relname} = ${tableName} AND ${pgClass.relkind} = 'p'`,
		)
		.limit(1);
	return rows.length > 0;
}

/** List attached monthly child partitions of a partitioned Postgres retention table. */
export async function listPgRetentionPartitions(
	db: DbQueryClient,
	spec: RetentionPartitionSpec,
): Promise<PgRetentionPartitionInfo[]> {
	if (coreStore(db) !== "postgres") return [];
	const parent = alias(pgClass, "parent");
	const child = alias(pgClass, "child");
	const rows = await db
		.select({
			name: child.relname,
			boundExpr: sql<
				string | null
			>`pg_get_expr(${child.relpartbound}, ${child.oid})`.as("bound_expr"),
		})
		.from(pgInherits as unknown as SQLiteTable)
		.innerJoin(
			parent as unknown as SQLiteTable,
			sql`${parent.oid} = ${pgInherits.inhparent}`,
		)
		.innerJoin(
			pgNamespace as unknown as SQLiteTable,
			sql`${pgNamespace.oid} = ${parent.relnamespace}`,
		)
		.innerJoin(
			child as unknown as SQLiteTable,
			sql`${child.oid} = ${pgInherits.inhrelid}`,
		)
		.where(
			sql`${pgNamespace.nspname} = current_schema() AND ${parent.relname} = ${spec.tableName} AND ${parent.relkind} = 'p'`,
		)
		.orderBy(child.relname);
	const partitions: PgRetentionPartitionInfo[] = [];
	for (const row of rows) {
		if (!row.boundExpr) continue;
		const match = PG_BOUND_EXPR.exec(row.boundExpr);
		if (!match?.[1] || !match[2]) continue;
		const monthMatch = /^(\d{4}-\d{2})/.exec(match[1]);
		if (!monthMatch?.[1]) continue;
		partitions.push({
			name: String(row.name),
			month: monthMatch[1],
			from: normalizeBound(spec, match[1]),
			to: normalizeBound(spec, match[2]),
		});
	}
	partitions.sort(
		(a, b) => a.month.localeCompare(b.month) || a.name.localeCompare(b.name),
	);
	return partitions;
}

/**
 * Create any missing monthly child partitions for `months` in one `db.batch()`
 * round trip. Safe to repeat (`CREATE TABLE IF NOT EXISTS`).
 */
export async function ensurePgRetentionPartitions(
	db: DbQueryClient,
	spec: RetentionPartitionSpec,
	months: readonly string[],
): Promise<string[]> {
	if (coreStore(db) !== "postgres" || months.length === 0) return [];
	const uniqueMonths = [...new Set(months)].sort();
	const names: string[] = [];
	const statements = uniqueMonths.map((month) => {
		retentionPartitionMonth(month);
		const name = assertPgPartitionIdent(retentionPartitionName(spec, month));
		names.push(name);
		const fromLit = new StringChunk(
			retentionPartitionBoundLiteral(spec, month, "from"),
		);
		const toLit = new StringChunk(
			retentionPartitionBoundLiteral(spec, month, "to"),
		);
		return db.run(
			sql`CREATE TABLE IF NOT EXISTS ${sql.identifier(name)} PARTITION OF ${sql.identifier(spec.tableName)} FOR VALUES FROM (${fromLit}) TO (${toLit})`,
		);
	});
	const [first, ...rest] = statements;
	if (first) await db.batch([first, ...rest]);
	return names;
}

/**
 * True when a monthly partition's entire half-open range `[from, to)` sits
 * strictly before the effective retention cutoff. For `audit_events`, the
 * standard (90-day) window governs whole-partition drops so non-telemetry rows
 * are never dropped early.
 */
export function isPgRetentionPartitionExpired(
	spec: RetentionPartitionSpec,
	partition: PgRetentionPartitionInfo,
	cutoff: D1RetentionPolicyCutoff,
): boolean {
	const effective =
		typeof cutoff === "object"
			? Math.min(cutoff.standard, cutoff.telemetry)
			: cutoff;
	if (spec.boundType === "timestamp") {
		const upperMs = Date.parse(partition.to);
		return Number.isFinite(upperMs) && upperMs <= Number(effective) * 1000;
	}
	return partition.to <= String(effective);
}

/** Count rows in a single attached Postgres monthly partition. */
export async function countPgRetentionPartitionRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	partitionName: string,
): Promise<number> {
	if (coreStore(db) !== "postgres") return 0;
	assertPgPartitionIdent(partitionName);
	if (!partitionName.startsWith(`${tableSpec.tableName}_`))
		throw new Error(
			`Partition ${partitionName} does not belong to ${tableSpec.tableName}`,
		);
	const rows = await db
		.select({ n: sql<number>`count(*)::int`.as("n") })
		.from(sql`${sql.identifier(partitionName)}`);
	return Number(rows[0]?.n ?? 0);
}

/**
 * Check whether an expired partition still holds rows protected by a table
 * delete guard (e.g. a still-running cron or workflow row).
 */
export async function hasPgRetentionPartitionGuardViolation(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	partitionName: string,
): Promise<boolean> {
	if (coreStore(db) !== "postgres") return false;
	assertPgPartitionIdent(partitionName);
	if (!partitionName.startsWith(`${tableSpec.tableName}_`))
		throw new Error(
			`Partition ${partitionName} does not belong to ${tableSpec.tableName}`,
		);
	if (tableSpec.tableName === "platform_cron_executions") {
		const rows = await db
			.select({ found: sql<number>`1`.as("found") })
			.from(sql`${sql.identifier(partitionName)}`)
			.where(sql`status = 'running'`)
			.limit(1);
		return rows.length > 0;
	}
	if (tableSpec.tableName === "workflow_run_ledger") {
		const rows = await db
			.select({ found: sql<number>`1`.as("found") })
			.from(sql`${sql.identifier(partitionName)}`)
			.where(sql`status IN ('queued', 'running')`)
			.limit(1);
		return rows.length > 0;
	}
	return false;
}

/**
 * Read one keyset-ordered page directly from a Postgres monthly partition in
 * portable column representation (for Parquet export and ref expansion).
 */
export async function readPgRetentionPartitionPage(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	partitionName: string,
	after: D1RetentionCursor | null,
	limit = D1_RETENTION_PAGE_ROWS,
): Promise<D1RetentionRow[]> {
	if (coreStore(db) !== "postgres") return [];
	assertPgPartitionIdent(partitionName);
	if (!partitionName.startsWith(`${tableSpec.tableName}_`))
		throw new Error(
			`Partition ${partitionName} does not belong to ${tableSpec.tableName}`,
		);
	const bounded = Math.max(
		1,
		Math.min(D1_RETENTION_PAGE_ROWS, Math.floor(limit)),
	);
	const tsCol = sql.identifier(tableSpec.timestamp.name);
	const idCol = sql.identifier("id");
	const columns = Object.values(
		getColumns(tableSpec.table),
	) as AnySQLiteColumn[];
	const projection: Record<string, SQL.Aliased<JsonValue>> = {};
	for (const c of columns) {
		if (c.generated) continue;
		const name = sql.identifier(c.name);
		const value =
			c.dataType === "object json"
				? sql<JsonValue>`${name}::text`
				: c.dataType === "boolean"
					? sql<JsonValue>`CASE WHEN ${name} IS NULL THEN NULL WHEN ${name} THEN 1 ELSE 0 END`
					: c.dataType === "object date"
						? sql<JsonValue>`extract(epoch FROM ${name})::double precision`
						: c.dataType === "number" || c.dataType === "bigint"
							? sql<JsonValue>`${name}::double precision`
							: sql<JsonValue>`${name}`;
		projection[c.name] = value.as(c.name);
	}
	projection.__timestamp = (
		tableSpec.format === "epoch_seconds"
			? sql<JsonValue>`${tsCol}::text`
			: sql<JsonValue>`${tsCol}`
	).as("__timestamp");

	const position = after
		? sql`(${tsCol}, ${idCol}) > (${tableSpec.format === "epoch_seconds" ? sql`${after.timestamp}::timestamptz` : sql`${after.timestamp}`}, ${after.id})`
		: sql`1 = 1`;
	return (await db
		.select(projection)
		.from(sql`${sql.identifier(partitionName)}`)
		.where(position)
		.orderBy(sql`${tsCol}`, sql`${idCol}`)
		.limit(bounded)) as D1RetentionRow[];
}

/**
 * Gate and execute `DROP TABLE` on an archived Postgres monthly partition.
 *
 * Refuses to drop unless:
 * - the store is Postgres and the partition is currently attached to `spec.tableName`;
 * - the partition's upper bound is expired past `cutoff`;
 * - every archive partition receipt passes `logArchiveRemovalBlocker === null`
 *   and sums to `expectedRowCount` (or `expectedRowCount === 0`);
 * - no guard-violating (running) rows exist in the partition;
 * - the partition's live row count still equals `expectedRowCount`.
 */
export async function dropPgRetentionPartition(
	db: DbQueryClient,
	spec: RetentionPartitionSpec,
	tableSpec: D1RetentionTableSpec,
	partition: PgRetentionPartitionInfo,
	cutoff: D1RetentionPolicyCutoff,
	archivePartitions: readonly LogArchivePartition[],
	expectedRowCount: number,
): Promise<boolean> {
	if (coreStore(db) !== "postgres")
		throw new Error("dropPgRetentionPartition requires CORE_STORE=postgres");
	if (!isPgRetentionPartitionExpired(spec, partition, cutoff))
		throw new Error(
			`Refusing to drop non-expired partition ${partition.name} (to=${partition.to})`,
		);
	if (expectedRowCount > 0) {
		if (archivePartitions.length === 0)
			throw new Error(
				`Refusing to drop ${partition.name}: missing_archive_receipt`,
			);
		let archivedTotal = 0;
		for (const archived of archivePartitions) {
			if (
				archived.table !== spec.tableName ||
				archived.month !== partition.month
			)
				throw new Error(
					`Refusing to drop ${partition.name}: archive_identity_mismatch`,
				);
			const blocker = logArchiveRemovalBlocker(archived);
			if (blocker !== null)
				throw new Error(`Refusing to drop ${partition.name}: ${blocker}`);
			archivedTotal += archived.rowCount;
		}
		if (archivedTotal !== expectedRowCount)
			throw new Error(
				`Refusing to drop ${partition.name}: archive_row_count_mismatch (${archivedTotal} !== ${expectedRowCount})`,
			);
	}
	const attached = await listPgRetentionPartitions(db, spec);
	if (!attached.some((entry) => entry.name === partition.name)) return false;
	if (
		await hasPgRetentionPartitionGuardViolation(db, tableSpec, partition.name)
	)
		throw new Error(
			`Refusing to drop ${partition.name}: partition_has_guarded_rows`,
		);
	const currentRows = await countPgRetentionPartitionRows(
		db,
		tableSpec,
		partition.name,
	);
	if (currentRows !== expectedRowCount)
		throw new Error(
			`Refusing to drop ${partition.name}: partition_row_count_changed (${currentRows} !== ${expectedRowCount})`,
		);
	await db.run(
		sql`DROP TABLE IF EXISTS ${sql.identifier(assertPgPartitionIdent(partition.name))}`,
	);
	return true;
}
