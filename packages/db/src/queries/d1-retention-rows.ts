import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getColumns, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { auditEvents } from "../schema/audit-events";
import { billingCallCostArchiveOutbox } from "../schema/billing-usage";
import { skillRuns as schemaSkillRuns } from "../schema/cognitive";
import { tedis as schemaTedis } from "../schema/tedis";
import { tediCallCosts } from "../schema/tedi-usage";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import {
	auditRetentionRanges,
	type D1RetentionPolicyCutoff,
	retentionExpiredPredicate,
	retentionTimestamp,
} from "./d1-retention";
import {
	D1_RETENTION_PAGE_ROWS,
	D1_RETENTION_TABLES,
	type D1RetentionTableSpec,
} from "./d1-retention-tables";
export function tableColumnNames(tableSpec: D1RetentionTableSpec): string[] {
	return Object.values(getColumns(tableSpec.table))
		.filter((column) => !(column as AnySQLiteColumn).generated)
		.map((column) => (column as AnySQLiteColumn).name);
}

/**
 * A row in LOGS_DB representation plus its native source fingerprint and
 * exact timestamp cursor. D1 rows also retain rowid in archive receipts.
 */
export type D1RetentionRow = Record<string, JsonValue>;

/** Timestamp and primary key of the last raw row read, including pinned rows. */
export interface D1RetentionCursor {
	timestamp: string | number;
	id: string;
}

export function d1RetentionCursor(row: D1RetentionRow): D1RetentionCursor {
	return { timestamp: row.__timestamp as string | number, id: String(row.id) };
}

/** Native stored columns in stable order, evaluated again by the delete fence. */
export function rowFingerprint(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
): SQL {
	const values = sql.join(
		tableColumnNames(tableSpec).map(
			(name) => sql`${tableSpec.table}.${sql.identifier(name)}`,
		),
		sql`, `,
	);
	return coreStore(db) === "postgres"
		? sql`jsonb_build_array(${values})::text`
		: sql`json_array(${values})`;
}

/**
 * One indexed age probe; audit telemetry also checks the action. A negative result
 * rules out all expired rows, including out-of-order inserts beyond the sweep
 * cursor. A positive result is conservative: validation and reference checks
 * still decide which candidates may move.
 */
export async function hasD1RetentionExpiredRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
): Promise<boolean> {
	const ranges =
		typeof cutoff === "object"
			? auditRetentionRanges(db, cutoff)
			: [retentionExpiredPredicate(db, tableSpec, cutoff)];
	const select = (range: SQL) =>
		db
			.select({ found: sql`1`.as("found") })
			.from(coreTable(db, tableSpec.table))
			.where(range);
	const first = select(ranges[0]!);
	const rows = await (
		ranges[1] ? first.unionAll(select(ranges[1])) : first
	).limit(1);
	return rows.length > 0;
}

/** Read in timestamp/primary-key order on both stores, without an insertion-order assumption. */
export async function readD1RetentionPage(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	after: D1RetentionCursor | null,
	limit = D1_RETENTION_PAGE_ROWS,
	cutoff?: D1RetentionPolicyCutoff,
	/** Read only this primary key, whatever its age. */
	onlyId?: string,
): Promise<D1RetentionRow[]> {
	const bounded = Math.max(
		1,
		Math.min(D1_RETENTION_PAGE_ROWS, Math.floor(limit)),
	);
	const timestamp = tableSpec.timestamp;
	const id = sql`${tableSpec.table}.id`;
	const pg = coreStore(db) === "postgres";
	const position = after
		? sql`(${timestamp}, ${id}) > (${pg && tableSpec.format === "epoch_seconds" ? sql`${after.timestamp}::timestamptz` : sql`${after.timestamp}`}, ${after.id})`
		: sql`1 = 1`;
	let candidates = sql`${timestamp} IS NOT NULL AND ${position}
		AND ${cutoff === undefined ? sql`1 = 1` : retentionExpiredPredicate(db, tableSpec, cutoff)}`;
	if (typeof cutoff === "object") {
		// Bound each action's index walk before merging. An OR or multi-action
		// sort can scan retained payments or the entire expired telemetry tail.
		const ranges = [
			auditRetentionRanges(db, cutoff)[0],
			...[...MCP_TELEMETRY_ACTIONS].map(
				(action) =>
					sql`${auditEvents.action} = ${action} AND ${timestamp} < ${retentionTimestamp(db, cutoff.telemetry)}`,
			),
		];
		candidates = sql`${id} IN (${sql.join(
			ranges.map(
				(range) => sql`SELECT candidate_id FROM (
			SELECT ${id} AS candidate_id FROM ${tableSpec.table} WHERE ${position} AND ${range}
			ORDER BY ${timestamp}, ${id} LIMIT ${bounded}) AS retention_range`,
			),
			sql` UNION ALL `,
		)})`;
	}
	if (onlyId !== undefined) candidates = sql`${id} = ${onlyId}`;
	return await db.all<D1RetentionRow>(sql`SELECT ${retentionRowColumns(db, tableSpec)}
		FROM ${tableSpec.table} WHERE ${candidates}
		ORDER BY ${timestamp}, ${id} LIMIT ${bounded}`);
}

/**
 * One row by primary key in the shape `readD1RetentionPage` returns, whatever
 * its age; callers judge expiry with `isD1RetentionExpired`.
 */
export async function readD1RetentionRow(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	id: string,
): Promise<D1RetentionRow | null> {
	const [row] = await readD1RetentionPage(
		db,
		tableSpec,
		null,
		1,
		undefined,
		id,
	);
	return row ?? null;
}

export async function readPlatformCallCostRetentionRow(
	db: DbQueryClient,
	id: string,
): Promise<D1RetentionRow | null> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	const [row] = await db.all<D1RetentionRow>(sql`
		SELECT ${retentionRowColumns(db, table)} FROM ${table.table}
		WHERE id = ${id} AND org_id IS NULL AND tedi_id IS NULL
		AND session_type = 'unattributed' AND run_id IS NULL AND work_item_id IS NULL
		AND billing_reservation_id IS NULL AND provider_execution_id IS NULL
		LIMIT 1`);
	return row ?? null;
}

export async function listSettledCallCostsToArchive(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
): Promise<D1RetentionRow[]> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	// Walk the bounded outbox page first so SQLite seeks the ledger by call ID.
	return db.all<D1RetentionRow>(sql`
		SELECT ${retentionRowColumns(db, table)}
		FROM (
			SELECT call_id FROM ${billingCallCostArchiveOutbox}
			WHERE organization_id = ${organizationId} ORDER BY call_id LIMIT ${limit}
		) AS queued
		CROSS JOIN ${tediCallCosts}
		WHERE ${tediCallCosts.id} = queued.call_id AND ${tediCallCosts.orgId} = ${organizationId}
		ORDER BY queued.call_id
	`);
}

export async function acknowledgeSettledCallCostArchive(
	db: DbQueryClient,
	organizationId: string,
	callIds: readonly string[],
): Promise<void> {
	await db.delete(coreTable(db, billingCallCostArchiveOutbox)).where(sql`
		organization_id = ${organizationId}
		AND ${anyIds(db, billingCallCostArchiveOutbox.callId, callIds)}
	`);
}

/** Retention row projection plus its source fingerprint and exact timestamp cursor. */
function retentionRowColumns(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
): SQL {
	const timestamp = tableSpec.timestamp;
	const pg = coreStore(db) === "postgres";
	const columns = Object.values(
		getColumns(tableSpec.table),
	) as AnySQLiteColumn[];
	// LOGS_DB uses the SQLite representation: JSON text, integer booleans and
	// epoch seconds. The source fingerprint still covers the native values.
	const projection = pg
		? sql.join(
				columns
					.filter((c) => !c.generated)
					.map((c) => {
						const name = sql.identifier(c.name);
						const value =
							c.dataType === "object json"
								? sql`${name}::text`
								: c.dataType === "boolean"
									? sql`CASE WHEN ${name} IS NULL THEN NULL WHEN ${name} THEN 1 ELSE 0 END`
									: c.dataType === "object date"
										? sql`extract(epoch FROM ${name})::double precision`
										: c.dataType === "number" || c.dataType === "bigint"
											? sql`${name}::double precision`
											: name;
						return sql`${value} AS ${name}`;
					}),
				sql`, `,
			)
		: sql`${tableSpec.table}.rowid AS __rowid, ${tableSpec.table}.*`;
	return sql`${projection}, ${rowFingerprint(db, tableSpec)} AS __fingerprint,
		${pg && tableSpec.format === "epoch_seconds" ? sql`${timestamp}::text` : timestamp} AS __timestamp`;
}

/** Whether rows name their tenant in `organization_id`, as tenant history readers filter them. */
export function hasD1RetentionTenantColumn(
	tableSpec: D1RetentionTableSpec,
): boolean {
	return tableColumnNames(tableSpec).includes("organization_id");
}

/**
 * A row by id under one organization's scope, as tenant history readers
 * filter it, keyed by column name. Works on the core store and on a logs
 * database; null when the row is absent or belongs to another organization.
 */
export async function readD1RetentionTenantRow(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	organizationId: string,
	id: string,
): Promise<Record<string, JsonValue> | null> {
	const columns = Object.fromEntries(
		tableColumnNames(tableSpec).map((name) => [
			name,
			sql<JsonValue>`${sql.identifier(name)}`.as(name),
		]),
	);
	const [row] = await db
		.select(columns)
		.from(coreTable(db, tableSpec.table))
		.where(
			sql`${sql.identifier("id")} = ${id} AND ${sql.identifier("organization_id")} = ${organizationId}`,
		)
		.limit(1);
	return row ?? null;
}

/** Archive owner for platform rows (call costs, cron runs) no organization owns. */
export const D1_RETENTION_PLATFORM_ARCHIVE_OWNER = "_platform";

/** Resolve indirect tenant ownership without changing the raw archive/copy rows. */
export async function groupD1RetentionArchiveRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
): Promise<Map<string, D1RetentionRow[]>> {
	const skillRuns = coreTable(db, schemaSkillRuns);
	const tedis = coreTable(db, schemaTedis);
	const runOrganizations = new Map<string, string>();
	const tediOrganizations = new Map<string, string>();
	if (tableSpec.tableName === "tedi_usage_events" && rows.length) {
		const owners = await db
			.select({ id: tedis.id, organizationId: tedis.organizationId })
			.from(tedis)
			.where(
				anyIds(db, tedis.id, [
					...new Set(rows.map((row) => String(row.tedi_id))),
				]),
			);
		for (const owner of owners)
			tediOrganizations.set(owner.id, owner.organizationId);
	}
	if (tableSpec.tableName === "skill_run_artifacts" && rows.length) {
		const runs = await db
			.select({ id: skillRuns.id, organizationId: skillRuns.organizationId })
			.from(skillRuns)
			.where(
				anyIds(
					db,
					skillRuns.id,
					rows.map((row) => String(row.run_id)),
				),
			);
		for (const run of runs) runOrganizations.set(run.id, run.organizationId);
	}
	const groups = new Map<string, D1RetentionRow[]>();
	for (const row of rows) {
		const org =
			tableSpec.tableName === "skill_run_artifacts"
				? runOrganizations.get(String(row.run_id))
				: tableSpec.tableName === "tedi_call_costs"
					? (row.org_id ?? D1_RETENTION_PLATFORM_ARCHIVE_OWNER)
					: tableSpec.tableName === "platform_cron_executions" ||
						  tableSpec.tableName === "workflow_run_ledger"
						? D1_RETENTION_PLATFORM_ARCHIVE_OWNER
						: tableSpec.tableName === "tedi_usage_events"
							? tediOrganizations.get(String(row.tedi_id))
							: row.organization_id;
		if (typeof org !== "string" || !org)
			throw new Error("Archive row has no valid organization");
		const group = groups.get(org) ?? [];
		group.push(row);
		groups.set(org, group);
	}
	return groups;
}
