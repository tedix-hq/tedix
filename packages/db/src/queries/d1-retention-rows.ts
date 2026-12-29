import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getColumns, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { anyIds } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { auditEvents } from "../schema-pg/tables/access";
import { billingCallCostArchiveOutbox } from "../schema-pg/tables/billing";
import { skillRuns } from "../schema-pg/tables/skills";
import { tediCallCosts, tedis } from "../schema-pg/tables/tedis";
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
 * exact timestamp cursor.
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

/** Native stored columns in stable order. */
function rowContent(tableSpec: D1RetentionTableSpec): SQL {
	const values = sql.join(
		tableColumnNames(tableSpec).map(
			(name) => sql`${tableSpec.core}.${sql.identifier(name)}`,
		),
		sql`, `,
	);
	return sql`jsonb_build_array(${values})::text`;
}

const contentHash = (content: SQL) =>
	sql`encode(sha256(convert_to(${content}, 'UTF8')), 'hex')`;

/**
 * A hash of the stored row, evaluated again by the delete fence. The row's
 * whole content would double what a page holds, and travel back to Postgres.
 */
export function rowFingerprint(tableSpec: D1RetentionTableSpec): SQL {
	return contentHash(rowContent(tableSpec));
}

/**
 * A page also ends at this much row content. It is held several times over
 * while it is copied and archived, next to everything else the isolate runs.
 */
const PAGE_CONTENT_BYTES = 4 * 1024 * 1024;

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
			? auditRetentionRanges(cutoff)
			: [retentionExpiredPredicate(tableSpec, cutoff)];
	const select = (range: SQL) =>
		db
			.select({ found: sql`1`.as("found") })
			.from(tableSpec.core)
			.where(range);
	const first = select(ranges[0]!);
	const rows = await (
		ranges[1] ? first.unionAll(select(ranges[1])) : first
	).limit(1);
	return rows.length > 0;
}

export async function readD1RetentionPage(
	...args: Parameters<typeof readD1RetentionPageWithEnd>
): Promise<D1RetentionRow[]> {
	return (await readD1RetentionPageWithEnd(...args)).rows;
}

/**
 * Read in timestamp/primary-key order, without an insertion-order assumption.
 * A page ends at `limit` rows or at PAGE_CONTENT_BYTES, with one row at least.
 */
export async function readD1RetentionPageWithEnd(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	after: D1RetentionCursor | null,
	limit = D1_RETENTION_PAGE_ROWS,
	cutoff?: D1RetentionPolicyCutoff,
	/** Read only this primary key, whatever its age. */
	onlyId?: string,
): Promise<{ rows: D1RetentionRow[]; reachedEnd: boolean }> {
	const bounded = Math.max(
		1,
		Math.min(D1_RETENTION_PAGE_ROWS, Math.floor(limit)),
	);
	const timestamp = tableSpec.timestamp;
	const id = sql`${tableSpec.core}.id`;
	const position = after
		? sql`(${timestamp}, ${id}) > (${tableSpec.format === "epoch_seconds" ? sql`${after.timestamp}::timestamptz` : sql`${after.timestamp}`}, ${after.id})`
		: sql`1 = 1`;
	let candidates = sql`${timestamp} IS NOT NULL AND ${position}
		AND ${cutoff === undefined ? sql`1 = 1` : retentionExpiredPredicate(tableSpec, cutoff)}`;
	if (typeof cutoff === "object") {
		// Bound each action's index walk before merging. An OR or multi-action
		// sort can scan retained payments or the entire expired telemetry tail.
		const ranges = [
			auditRetentionRanges(cutoff)[0],
			...[...MCP_TELEMETRY_ACTIONS].map(
				(action) =>
					sql`${auditEvents.action} = ${action} AND ${timestamp} < ${retentionTimestamp(cutoff.telemetry)}`,
			),
		];
		candidates = sql`${id} IN (${sql.join(
			ranges.map(
				(range) => sql`SELECT candidate_id FROM (
			SELECT ${id} AS candidate_id FROM ${tableSpec.core} WHERE ${position} AND ${range}
			ORDER BY ${timestamp}, ${id} LIMIT ${bounded}) AS retention_range`,
			),
			sql` UNION ALL `,
		)})`;
	}
	if (onlyId !== undefined) candidates = sql`${id} = ${onlyId}`;
	const page = await db.all<D1RetentionRow>(sql`
		SELECT ${retentionColumnNames(tableSpec)}, ${contentHash(sql`__content`)} AS __fingerprint,
			__timestamp, __found FROM (
			SELECT page.*, count(*) OVER () AS __found,
				sum(octet_length(__content)) OVER (ORDER BY __position, id ROWS UNBOUNDED PRECEDING)
					- octet_length(__content) AS __before
			FROM (SELECT ${retentionProjection(tableSpec)}, ${rowContent(tableSpec)} AS __content,
				${retentionTimestampText(tableSpec)} AS __timestamp, ${timestamp} AS __position
				FROM ${tableSpec.core} WHERE ${candidates}
				ORDER BY ${timestamp}, ${id} LIMIT ${bounded}) AS page
		) AS sized WHERE __before < ${PAGE_CONTENT_BYTES} ORDER BY __position, id`);
	const found = Number(page[0]?.__found ?? 0);
	return {
		rows: page.map(({ __found: _, ...row }) => row),
		reachedEnd: found < bounded && page.length === found,
	};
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

const platformCallCostById = (id: string) => sql`id = ${id}
		AND org_id IS NULL AND tedi_id IS NULL
		AND session_type = 'unattributed' AND run_id IS NULL AND work_item_id IS NULL
		AND billing_reservation_id IS NULL AND provider_execution_id IS NULL`;

export async function readPlatformCallCostRetentionRow(
	db: DbQueryClient,
	id: string,
): Promise<D1RetentionRow | null> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	const [row] = await db.all<D1RetentionRow>(sql`
		SELECT ${retentionRowColumns(table)} FROM ${table.core}
		WHERE ${platformCallCostById(id)} LIMIT 1`);
	return row ?? null;
}

/** The same row as copied to a logs database, which already stores this shape. */
export async function readPlatformCallCostLogsRow(
	logs: DbQueryClient,
	id: string,
): Promise<D1RetentionRow | null> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	const [row] = await logs.all<D1RetentionRow>(sql`
		SELECT * FROM ${table.table}
		WHERE ${platformCallCostById(id)} LIMIT 1`);
	return row ?? null;
}

export async function listSettledCallCostsToArchive(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
): Promise<D1RetentionRow[]> {
	const table = D1_RETENTION_TABLES.tedi_call_costs!;
	// Walk the bounded outbox page first, then seek the ledger by call ID.
	return db.all<D1RetentionRow>(sql`
		SELECT ${retentionRowColumns(table)}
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
	await db.delete(billingCallCostArchiveOutbox).where(sql`
		organization_id = ${organizationId}
		AND ${anyIds(billingCallCostArchiveOutbox.callId, callIds)}
	`);
}

/** Retention row projection plus its source fingerprint and exact timestamp cursor. */
const retentionRowColumns = (tableSpec: D1RetentionTableSpec): SQL =>
	sql`${retentionProjection(tableSpec)}, ${rowFingerprint(tableSpec)} AS __fingerprint,
		${retentionTimestampText(tableSpec)} AS __timestamp`;

const retentionTimestampText = ({ format, timestamp }: D1RetentionTableSpec) =>
	format === "epoch_seconds" ? sql`${timestamp}::text` : sql`${timestamp}`;

const retentionColumnNames = (tableSpec: D1RetentionTableSpec): SQL =>
	sql.join(
		tableColumnNames(tableSpec).map((name) => sql`${sql.identifier(name)}`),
		sql`, `,
	);

function retentionProjection(tableSpec: D1RetentionTableSpec): SQL {
	const columns = Object.values(
		getColumns(tableSpec.table),
	) as AnySQLiteColumn[];
	// LOGS_DB uses the SQLite representation: JSON text, integer booleans and
	// epoch seconds. The source fingerprint still covers the native values.
	return sql.join(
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
	);
}

/** Whether rows name their tenant in `organization_id`, as tenant history readers filter them. */
export function hasD1RetentionTenantColumn(
	tableSpec: D1RetentionTableSpec,
): boolean {
	return tableColumnNames(tableSpec).includes("organization_id");
}

/**
 * A row by id under one organization's scope, as tenant history readers
 * filter it, keyed by column name. Portable SQL over the physical table name,
 * so it reads the core store and a logs database alike; null when the row is
 * absent or belongs to another organization.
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
		.from(sql`${sql.identifier(tableSpec.tableName)}`)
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
	const runOrganizations = new Map<string, string>();
	const tediOrganizations = new Map<string, string>();
	if (tableSpec.tableName === "tedi_usage_events" && rows.length) {
		const owners = await db
			.select({ id: tedis.id, organizationId: tedis.organizationId })
			.from(tedis)
			.where(
				anyIds(tedis.id, [...new Set(rows.map((row) => String(row.tedi_id)))]),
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
