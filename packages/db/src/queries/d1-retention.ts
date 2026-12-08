/**
 * Retention engine statements for append-only ledgers in the core store.
 *
 * The policy (mode, keep days, per-run cap) lives in `d1_retention_policies`
 * rows. This module owns the engine side: which tables are supported, how
 * each one is timestamped, the minimum window it may never go below, and the
 * bounded statements a run uses.
 *
 * Indexed age probes skip idle tables. Pages walk expired rows by timestamp
 * and primary key on both D1 and Postgres. Deletes recheck age, references and
 * the source fingerprint, using bounded JSON row lists below D1's bind cap.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { eq, getColumns, type SQL, sql, StringChunk } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { alias, pgTable, text } from "drizzle-orm/pg-core";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead, jsonType } from "../core-store/dialect";
import { auditMetadataRefs as schemaAuditMetadataRefs } from "../schema/audit-metadata-refs";
import { osGadgetExecutions as schemaOsGadgetExecutions } from "../schema/os-workspaces";
import { tediArtifacts as schemaTediArtifacts } from "../schema/cognitive-runtime";
import { workEvidence as schemaWorkEvidence } from "../schema/work-items";
import { memoryFacts as schemaMemoryFacts } from "../schema/memory-graph";
import { skillRuns as schemaSkillRuns } from "../schema/cognitive";
import { tedis as schemaTedis } from "../schema/tedis";
import { auditEvents } from "../schema/audit-events";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import {
	logArchiveRemovalBlocker,
	type LogArchivePartition,
} from "../utils/log-archive";
import type { ParquetColumnSpec } from "../utils/parquet";
import {
	retentionPartitionBoundLiteral,
	retentionPartitionMonth,
	retentionPartitionName,
	type RetentionPartitionSpec,
} from "../schema-pg/retention-partitions";
import {
	billingCallCostArchiveOutbox,
	billingUsageQuarantines,
} from "../schema/billing";
import { skillRunArtifacts, skillRuns } from "../schema/cognitive";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/cognitive-runtime";
import {
	type D1RetentionPolicyRow,
	D1_RETENTION_MODES,
	d1RetentionPolicies,
} from "../schema/d1-retention";
import {
	externalAgentAttributions,
	externalAgentReviewEvidence,
} from "../schema/external-agent-identity";
import { kernelRequestEvents } from "../schema/kernel-requests";
import { LOGS_DB_TABLE_NAMES } from "../schema/logs-db";
import { widgetEvents } from "../schema/analytics";
import { platformCronExecutions } from "../schema/platform-cron-executions";
import { providerExecutionAttempts } from "../schema/provider-executions";
import {
	siteReconciliationFindings,
	siteReconciliationRuns,
} from "../schema/site-reconciliation";
import { tediCallCosts, tediUsageEvents } from "../schema/tedis";
import { workflowRunLedger } from "../schema/workflow-runs";

/** Rows the backlog estimate samples for the average row size. */
export const D1_RETENTION_SAMPLE_ROWS = 50;

/** Rows one page reads and one delete statement names; a run moves one page per step. */
export const D1_RETENTION_PAGE_ROWS = 500;

/**
 * How a supported table stores its age.
 * - `epoch_seconds`: integer Unix seconds (Drizzle `mode: "timestamp"`).
 * - `text`: ISO-8601 or SQLite `CURRENT_TIMESTAMP` text. Both sort by date
 *   prefix, so the cutoff is compared as a `YYYY-MM-DD` day boundary.
 */
export type D1RetentionTimestampFormat = "epoch_seconds" | "text";

export interface D1RetentionTableSpec {
	tableName: string;
	table: SQLiteTable;
	timestamp: AnySQLiteColumn;
	format: D1RetentionTimestampFormat;
	/** A policy window below this is raised to it. */
	minKeepDays: number;
	/** The logs database holds this table, so `move_to_logs_db` may run. */
	logsDb: boolean;
}

function spec(
	tableName: string,
	table: SQLiteTable,
	timestamp: AnySQLiteColumn,
	format: D1RetentionTimestampFormat,
	minKeepDays: number,
): D1RetentionTableSpec {
	return {
		tableName,
		table,
		timestamp,
		format,
		minKeepDays,
		logsDb: LOGS_DB_TABLE_NAMES.has(tableName),
	};
}

/**
 * Floor for attribution moves. The attribution writers look in the logs
 * database before inserting a row at least this old (minus a day of clock
 * slack), so a replay of a moved row is answered from its copy.
 */
export const EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS = 7;

/**
 * Tables the engine may touch. Reference guards must prevent foreign-key
 * failures or cascades; historical readers must tolerate or merge moved rows.
 */
export const D1_RETENTION_TABLES: Readonly<
	Record<string, D1RetentionTableSpec>
> = Object.freeze({
	audit_events: spec(
		"audit_events",
		auditEvents,
		auditEvents.timestamp,
		"epoch_seconds",
		// 90 days in D1 covers incident review (decision 5c5512a5).
		90,
	),
	tedi_runtime_events: spec(
		"tedi_runtime_events",
		tediRuntimeEvents,
		tediRuntimeEvents.createdAt,
		"text",
		14,
	),
	kernel_runtime_events: spec(
		"kernel_runtime_events",
		kernelRuntimeEvents,
		kernelRuntimeEvents.createdAt,
		"text",
		14,
	),
	skill_run_artifacts: spec(
		"skill_run_artifacts",
		skillRunArtifacts,
		skillRunArtifacts.createdAt,
		"text",
		14,
	),
	tedi_call_costs: spec(
		"tedi_call_costs",
		tediCallCosts,
		tediCallCosts.createdAt,
		"text",
		// Keep the existing age floor for the finalized platform receipt pilot.
		90,
	),
	// A request's history; `listKernelRequestEvents` merges both stores.
	kernel_request_events: spec(
		"kernel_request_events",
		kernelRequestEvents,
		kernelRequestEvents.createdAt,
		"text",
		30,
	),
	// Finished runs only. The summary's last success/failure reads main, so
	// keep the 90 days the old delete kept.
	platform_cron_executions: spec(
		"platform_cron_executions",
		platformCronExecutions,
		platformCronExecutions.createdAt,
		"text",
		90,
	),
	// Formerly deleted by the nightly cleanup at these ages; readers never
	// saw older rows, so none of them merges the logs store.
	tedi_usage_events: spec(
		"tedi_usage_events",
		tediUsageEvents,
		tediUsageEvents.createdAt,
		"text",
		30,
	),
	widget_events: spec(
		"widget_events",
		widgetEvents,
		widgetEvents.createdAt,
		"text",
		30,
	),
	workflow_run_ledger: spec(
		"workflow_run_ledger",
		workflowRunLedger,
		workflowRunLedger.startedAt,
		"text",
		90,
	),
	// Provenance: only verified-copy moves, and only `mcp_execution` rows that
	// no review evidence cites (`attributionIsMovable`).
	external_agent_attributions: spec(
		"external_agent_attributions",
		externalAgentAttributions,
		externalAgentAttributions.occurredAt,
		"text",
		EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS,
	),
	provider_execution_attempts: spec(
		"provider_execution_attempts",
		providerExecutionAttempts,
		providerExecutionAttempts.authorizedAt,
		"text",
		90,
	),
	billing_usage_quarantines: spec(
		"billing_usage_quarantines",
		billingUsageQuarantines,
		billingUsageQuarantines.createdAt,
		"text",
		90,
	),
	site_reconciliation_runs: spec(
		"site_reconciliation_runs",
		siteReconciliationRuns,
		siteReconciliationRuns.completedAt,
		"text",
		7,
	),
});

export function getD1RetentionTableSpec(
	tableName: string,
): D1RetentionTableSpec | null {
	return Object.hasOwn(D1_RETENTION_TABLES, tableName)
		? (D1_RETENTION_TABLES[tableName] ?? null)
		: null;
}

export const MCP_TELEMETRY_KEEP_DAYS = 14;

export type D1RetentionCutoff = number | string;

export type D1RetentionPolicyCutoff =
	| D1RetentionCutoff
	| {
			standard: number;
			telemetry: number;
	  };

/** Audit telemetry may move earlier; all other actions retain the policy window. */
export function d1RetentionPolicyCutoff(
	tableSpec: D1RetentionTableSpec,
	now: Date,
	policy: Pick<D1RetentionPolicyRow, "keepDays">,
): D1RetentionPolicyCutoff {
	const standard = d1RetentionCutoff(
		tableSpec,
		now,
		d1RetentionEffectiveKeepDays(tableSpec, policy),
	);
	return tableSpec.tableName === "audit_events"
		? {
				standard: Number(standard),
				telemetry: Number(
					d1RetentionCutoff(tableSpec, now, MCP_TELEMETRY_KEEP_DAYS),
				),
			}
		: standard;
}

function auditRetentionRanges(
	db: DbQueryClient,
	cutoff: {
		standard: number;
		telemetry: number;
	},
): [SQL, SQL] {
	return [
		sql`${auditEvents.timestamp} < ${retentionTimestamp(db, Math.min(cutoff.standard, cutoff.telemetry))}`,
		sql`${anyIds(db, auditEvents.action, [...MCP_TELEMETRY_ACTIONS])}
			AND ${auditEvents.timestamp} < ${retentionTimestamp(db, cutoff.telemetry)}`,
	];
}

function retentionExpiredPredicate(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
): SQL {
	if (typeof cutoff !== "object")
		return sql`${tableSpec.timestamp} < ${tableSpec.format === "epoch_seconds" ? retentionTimestamp(db, Number(cutoff)) : sql`${cutoff}`}`;
	return sql`(${sql.join(auditRetentionRanges(db, cutoff), sql` OR `)})`;
}

function retentionTimestamp(db: DbQueryClient, seconds: number): SQL {
	return coreStore(db) === "postgres"
		? sql`to_timestamp(${seconds})`
		: sql`${seconds}`;
}

/** The exclusive cutoff value in the table's own timestamp representation. */
export function d1RetentionCutoff(
	tableSpec: D1RetentionTableSpec,
	now: Date,
	keepDays: number,
): D1RetentionCutoff {
	const cutoffMs = now.getTime() - keepDays * 86_400_000;
	if (tableSpec.format === "epoch_seconds") return Math.floor(cutoffMs / 1000);
	return new Date(cutoffMs).toISOString().slice(0, 10);
}

export function isD1RetentionExpired(
	tableSpec: D1RetentionTableSpec,
	value: unknown,
	cutoff: D1RetentionPolicyCutoff,
	action?: unknown,
): boolean {
	if (typeof cutoff === "object") {
		return isD1RetentionExpired(
			tableSpec,
			value,
			typeof action === "string" && MCP_TELEMETRY_ACTIONS.has(action)
				? cutoff.telemetry
				: cutoff.standard,
		);
	}
	if (value === null || value === undefined) return false;
	if (tableSpec.format === "epoch_seconds") {
		return (
			typeof value === "number" &&
			Number.isFinite(new Date(value * 1000).getTime()) &&
			value < (cutoff as number)
		);
	}
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$/.test(value)
	)
		return false;
	const parsed = new Date(
		value.length === 10
			? `${value}T00:00:00Z`
			: `${value.replace(" ", "T").replace(/Z$/, "")}Z`,
	);
	return (
		Number.isFinite(parsed.getTime()) &&
		parsed.toISOString().slice(0, 10) === value.slice(0, 10) &&
		value < (cutoff as string)
	);
}

/**
 * The keep window a run uses: the row's `keep_days`, raised to the table's
 * floor. A row below the floor (the shipped audit seed says 14 days against
 * a 90-day floor) runs with the floor and reports both values, instead of
 * being refused on every tick and never even dry-running.
 */
export function d1RetentionEffectiveKeepDays(
	tableSpec: Pick<D1RetentionTableSpec, "minKeepDays">,
	policy: Pick<D1RetentionPolicyRow, "keepDays">,
): number {
	return Math.max(policy.keepDays, tableSpec.minKeepDays);
}

/** Why a policy row cannot run; null when it can. */
export function d1RetentionPolicyProblem(
	policy: Pick<D1RetentionPolicyRow, "tableName" | "mode" | "keepDays">,
): string | null {
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	if (!tableSpec) return "unsupported_table";
	if (!D1_RETENTION_MODES.includes(policy.mode)) return "unsupported_mode";
	if (!Number.isInteger(policy.keepDays)) return "keep_days_not_integer";
	if (
		policy.tableName === "tedi_call_costs" &&
		policy.mode === "move_to_logs_db"
	)
		return "call_cost_source_retirement_disabled";
	if (
		policy.mode === "copy_to_logs_db" &&
		policy.tableName !== "tedi_call_costs"
	)
		return "logs_db_unsupported";
	if (policy.mode === "move_to_logs_db" && !tableSpec.logsDb) {
		return "logs_db_unsupported";
	}
	return null;
}

export async function listActiveD1RetentionPolicies(
	db: DbQueryClient,
): Promise<D1RetentionPolicyRow[]> {
	const rows = await db
		.select()
		.from(coreTable(db, d1RetentionPolicies))
		.orderBy(d1RetentionPolicies.tableName);
	return rows.filter((row) => row.mode !== "off");
}

export async function readCallCostRetentionPolicy(db: DbQueryClient) {
	const policies = coreTable(db, d1RetentionPolicies);
	const [policy] = await db
		.select()
		.from(policies)
		.where(eq(policies.tableName, "tedi_call_costs"))
		.limit(1);
	return policy ?? null;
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
function rowFingerprint(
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

/** An artifact row's run must be finished and not queued for a restart. */
function artifactRunIsTerminal(): SQL {
	return sql`EXISTS (
		SELECT 1 FROM ${skillRuns}
		WHERE ${skillRuns.id} = ${skillRunArtifacts.runId}
		AND ${skillRuns.status} IN ('completed', 'failed', 'canceled')
		AND ${skillRuns.completedAt} IS NOT NULL
		AND ${skillRuns.restartRequestedAt} IS NULL
	)`;
}

/** `/runs/<id>/` segments of a `skill://` URI; the trailing slash is implied. */
function skillUriRunIds(uri: unknown): string[] {
	if (typeof uri !== "string" || !uri.startsWith("skill://")) return [];
	const ids: string[] = [];
	for (const match of `${uri}/`.matchAll(/\/runs\/([^/]+)\//g)) {
		if (match[1]) ids.push(match[1]);
	}
	return ids;
}

function pinKey(organizationId: unknown, id: unknown): string {
	return `${String(organizationId)}\u0000${String(id)}`;
}

/**
 * Everything that currently pins a skill run or one of its artifacts inside
 * its organization: a memory fact whose `skill://` source names the run, Work
 * evidence that cites the artifact directly, and Work evidence that cites a
 * registry artifact produced by the run (by run id, by its governed producer
 * execution, or by a `skill://` URI). The pinned set is small (a few hundred
 * rows live) while the artifact ledger holds hundreds of thousands, so it is
 * read once per page and applied in memory. A correlated `NOT EXISTS` per
 * candidate row scanned every fact of the organization again for each row
 * (millions of rows read per page), which exhausted D1's CPU budget in
 * production.
 */
interface D1ArtifactPins {
	/** `organization\0runId` */
	runs: Set<string>;
	/** `organization\0artifactId` */
	artifacts: Set<string>;
}

async function loadArtifactPins(db: DbQueryClient): Promise<D1ArtifactPins> {
	const osGadgetExecutions = coreTable(db, schemaOsGadgetExecutions);
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	const workEvidence = coreTable(db, schemaWorkEvidence);
	const memoryFacts = coreTable(db, schemaMemoryFacts);
	const pins: D1ArtifactPins = { runs: new Set(), artifacts: new Set() };
	const facts = await db
		.select({
			organizationId: memoryFacts.organizationId,
			source: memoryFacts.source,
		})
		.from(memoryFacts)
		// A binary prefix range seeks idx_memory_facts_source; substr scanned
		// every organization's facts on each retention page and delete recheck.
		.where(
			sql`${memoryFacts.source} >= 'skill://' AND ${memoryFacts.source} < 'skill:/0'`,
		);
	for (const fact of facts) {
		for (const runId of skillUriRunIds(fact.source))
			pins.runs.add(pinKey(fact.organizationId, runId));
	}
	const evidence = await db
		.select({
			orgId: workEvidence.orgId,
			uri: workEvidence.uri,
			resolvedArtifactId: jsonRead(db, workEvidence.metadata, [
				"_tedixEvidence",
				"artifactId",
			]).mapWith(String),
		})
		.from(workEvidence)
		.where(sql`substr(${workEvidence.uri}, 1, 11) = 'artifact://'`);
	// Registry artifact ids each evidence row may name, by organization.
	const registryCandidates = new Map<string, Set<string>>();
	for (const row of evidence) {
		const direct = row.uri.slice("artifact://".length);
		pins.artifacts.add(pinKey(row.orgId, direct));
		const candidates = registryCandidates.get(direct) ?? new Set<string>();
		candidates.add(row.orgId);
		registryCandidates.set(direct, candidates);
		if (typeof row.resolvedArtifactId === "string" && row.resolvedArtifactId) {
			const resolved =
				registryCandidates.get(row.resolvedArtifactId) ?? new Set<string>();
			resolved.add(row.orgId);
			registryCandidates.set(row.resolvedArtifactId, resolved);
		}
	}
	const producerExecutions = new Map<string, Set<string>>();
	const candidateIds = [...registryCandidates.keys()];
	for (
		let start = 0;
		start < candidateIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = candidateIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const registered = await db
			.select({
				id: tediArtifacts.id,
				organizationId: tediArtifacts.organizationId,
				runId: tediArtifacts.runId,
				producerExecutionId: tediArtifacts.producerExecutionId,
				uri: tediArtifacts.uri,
			})
			.from(tediArtifacts)
			.where(anyIds(db, tediArtifacts.id, chunk));
		for (const artifact of registered) {
			// Evidence pins a registry artifact only inside its own organization.
			if (!registryCandidates.get(artifact.id)?.has(artifact.organizationId))
				continue;
			if (artifact.runId)
				pins.runs.add(pinKey(artifact.organizationId, artifact.runId));
			for (const runId of skillUriRunIds(artifact.uri))
				pins.runs.add(pinKey(artifact.organizationId, runId));
			if (artifact.producerExecutionId) {
				const orgs =
					producerExecutions.get(artifact.producerExecutionId) ??
					new Set<string>();
				orgs.add(artifact.organizationId);
				producerExecutions.set(artifact.producerExecutionId, orgs);
			}
		}
	}
	const executionIds = [...producerExecutions.keys()];
	for (
		let start = 0;
		start < executionIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = executionIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const executions = await db
			.select({
				id: osGadgetExecutions.id,
				organizationId: osGadgetExecutions.organizationId,
				runId: osGadgetExecutions.runId,
			})
			.from(osGadgetExecutions)
			.where(anyIds(db, osGadgetExecutions.id, chunk));
		for (const execution of executions) {
			if (
				execution.runId &&
				producerExecutions.get(execution.id)?.has(execution.organizationId)
			)
				pins.runs.add(pinKey(execution.organizationId, execution.runId));
		}
	}
	return pins;
}

/** The columns the reference check needs from an artifact row. */
interface D1ArtifactCandidate {
	id?: JsonValue;
	run_id?: JsonValue;
}

/**
 * IDs of artifact rows that may leave the main database right now: the run
 * exists, is finished and not restarting, and neither the run nor the artifact
 * is pinned. Reads the current pins and the rows' runs, so a reference added
 * after an earlier check is honoured.
 */
async function movableArtifactIds(
	db: DbQueryClient,
	rows: readonly D1ArtifactCandidate[],
): Promise<Set<string>> {
	const skillRuns = coreTable(db, schemaSkillRuns);
	const movable = new Set<string>();
	if (rows.length === 0) return movable;
	const pins = await loadArtifactPins(db);
	const runIds = [...new Set(rows.map((row) => String(row.run_id)))];
	const runs = new Map<
		string,
		{
			id: string;
			organizationId: string;
			status: string;
			completedAt: unknown;
			restartRequestedAt: unknown;
		}
	>();
	for (let start = 0; start < runIds.length; start += D1_RETENTION_PAGE_ROWS) {
		const chunk = runIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const found = await db
			.select({
				id: skillRuns.id,
				organizationId: skillRuns.organizationId,
				status: skillRuns.status,
				completedAt: skillRuns.completedAt,
				restartRequestedAt: skillRuns.restartRequestedAt,
			})
			.from(skillRuns)
			.where(anyIds(db, skillRuns.id, chunk));
		for (const run of found) runs.set(run.id, run);
	}
	for (const row of rows) {
		const run = runs.get(String(row.run_id));
		if (
			!run ||
			!["completed", "failed", "canceled"].includes(run.status) ||
			run.completedAt === null ||
			run.completedAt === undefined ||
			run.restartRequestedAt !== null
		)
			continue;
		if (pins.runs.has(pinKey(run.organizationId, run.id))) continue;
		if (pins.artifacts.has(pinKey(run.organizationId, row.id))) continue;
		movable.add(String(row.id));
	}
	return movable;
}

/**
 * Work-bound and reviewable receipts stay in core. Existing reviews use
 * the (organization, execution) unique index to keep their source pinned.
 */
function attributionIsMovable(db: DbQueryClient): SQL {
	return sql`${externalAgentAttributions.targetType} = 'mcp_execution'
		AND ${externalAgentAttributions.workItemId} IS NULL
		AND ${jsonType(db, externalAgentAttributions.metadata, ["reputationContext"])} IS NULL
		AND NOT EXISTS (
		SELECT 1 FROM ${externalAgentReviewEvidence}
		WHERE ${externalAgentReviewEvidence.organizationId} = ${externalAgentAttributions.organizationId}
		AND ${externalAgentReviewEvidence.executionAttributionId} = ${externalAgentAttributions.id}
	)`;
}

/** Workers AI's reported charge is present, including a reported zero charge. */
export function platformCallCostCanBeCopied(row: D1RetentionRow): boolean {
	return (
		row.org_id === null &&
		row.tedi_id === null &&
		row.session_type === "unattributed" &&
		row.run_id === null &&
		row.work_item_id === null &&
		row.billing_reservation_id === null &&
		row.provider_execution_id === null &&
		row.usage_kind === null &&
		row.usage_unit === null &&
		row.usage_quantity === null &&
		row.source === "ai-gateway-log" &&
		row.provider === "workers-ai" &&
		row.cost_basis === "gateway_reported" &&
		row.data_quality === "ok" &&
		typeof row.raw_reported_cost_usd === "number" &&
		row.raw_reported_cost_usd >= 0 &&
		Number.isSafeInteger(Math.round(row.raw_reported_cost_usd * 1_000_000)) &&
		row.raw_reported_cost_usd === row.estimated_cost_usd
	);
}

/**
 * Filter expired candidates before copying. Keep the raw page's cursor and
 * end marker: an entirely pinned page does not mean the sweep has ended.
 * Callers accumulate referencedRows in the run report.
 */
export async function filterD1RetentionReferencedRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: D1RetentionRow[],
	_cutoff: D1RetentionPolicyCutoff,
): Promise<{ rows: D1RetentionRow[]; referencedRows: number }> {
	if (tableSpec.tableName === "tedi_call_costs") {
		const eligible = rows.filter(platformCallCostCanBeCopied);
		return { rows: eligible, referencedRows: rows.length - eligible.length };
	}
	if (
		rows.length === 0 ||
		![
			"skill_run_artifacts",
			"external_agent_attributions",
			"provider_execution_attempts",
			"billing_usage_quarantines",
			"site_reconciliation_runs",
			"platform_cron_executions",
			"workflow_run_ledger",
		].includes(tableSpec.tableName)
	)
		return { rows, referencedRows: 0 };
	let movable: Set<string>;
	if (tableSpec.tableName === "skill_run_artifacts") {
		movable = await movableArtifactIds(db, rows);
	} else {
		const id = sql<string>`${tableSpec.table}.id`;
		const found = await db
			.select({ id })
			.from(coreTable(db, tableSpec.table))
			.where(
				sql`${anyIds(
					db,
					id,
					rows.map((row) => String(row.id)),
				)} AND ${retentionDeleteGuard(db, tableSpec)}`,
			);
		movable = new Set(found.map((row) => row.id));
	}
	const filtered = rows.filter((row) => movable.has(String(row.id)));
	return { rows: filtered, referencedRows: rows.length - filtered.length };
}

/** Table-specific condition every retention delete repeats. */
function retentionDeleteGuard(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
): SQL {
	if (tableSpec.tableName === "provider_execution_attempts")
		return sql`NOT EXISTS (SELECT 1 FROM ${tediCallCosts} WHERE ${tediCallCosts.executionId} = ${providerExecutionAttempts.id})`;
	if (tableSpec.tableName === "billing_usage_quarantines")
		return sql`NOT EXISTS (SELECT 1 FROM ${tediCallCosts} WHERE ${tediCallCosts.gatewayLogId} = ${billingUsageQuarantines.gatewayLogId})`;
	if (tableSpec.tableName === "site_reconciliation_runs")
		return sql`NOT EXISTS (SELECT 1 FROM ${siteReconciliationFindings} WHERE ${siteReconciliationFindings.runId} = ${siteReconciliationRuns.id})
			AND EXISTS (SELECT 1 FROM site_reconciliation_runs newer
				WHERE newer.organization_id = ${siteReconciliationRuns.organizationId}
				AND newer.completed_at > ${siteReconciliationRuns.completedAt})`;
	if (tableSpec.tableName === "skill_run_artifacts")
		return artifactRunIsTerminal();
	if (tableSpec.tableName === "external_agent_attributions")
		return attributionIsMovable(db);
	if (tableSpec.tableName === "tedi_call_costs") return sql`1 = 0`;
	// A running row is still updated by its finish or the abandonment sweep.
	if (tableSpec.tableName === "platform_cron_executions")
		return sql`${platformCronExecutions.status} <> 'running'`;
	if (tableSpec.tableName === "workflow_run_ledger")
		return sql`${workflowRunLedger.status} NOT IN ('queued', 'running')`;
	return sql`1 = 1`;
}

/**
 * Delete statements for rows the run already read and judged expired: one
 * statement per page of primary keys and fingerprints. The cutoff is tested
 * again so a row can never be removed while
 * it is still inside the keep window. Artifact rows also require a finished,
 * non-restarting run; `deleteD1RetentionRows` re-applies the reference pins
 * before building these. Attribution rows are re-tested against
 * `attributionIsMovable`, so a review recorded since the copy keeps its row.
 * Every row must still match the fingerprint read with it: a row updated
 * after its copy is left in place, and a later run copies and archives the
 * new version before removing it.
 */
export function buildD1RetentionDeleteStatements(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	cutoff: D1RetentionPolicyCutoff,
) {
	const statements = [];
	const id = sql`${tableSpec.table}.id`;
	for (let start = 0; start < rows.length; start += D1_RETENTION_PAGE_ROWS) {
		const chunk = rows.slice(start, start + D1_RETENTION_PAGE_ROWS);
		for (const row of chunk) {
			if (typeof row.__fingerprint !== "string")
				throw new Error(
					`retention delete needs the fingerprint read with row ${row.id}`,
				);
		}
		const snapshots = JSON.stringify(
			chunk.map((row) => ({ id: row.id, fingerprint: row.__fingerprint })),
		);
		const snapshotMatch =
			coreStore(db) === "postgres"
				? sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${snapshots}::text::jsonb) AS snapshot(entry) WHERE snapshot.entry->>'id' = ${id} AND snapshot.entry->>'fingerprint' = ${rowFingerprint(db, tableSpec)})`
				: sql`EXISTS (SELECT 1 FROM json_each(${snapshots}) AS snapshot WHERE json_extract(snapshot.value, '$.id') = ${id} AND json_extract(snapshot.value, '$.fingerprint') = ${rowFingerprint(db, tableSpec)})`;
		statements.push(
			db
				.delete(coreTable(db, tableSpec.table))
				.where(sql`${anyIds(
					db,
					id,
					chunk.map((row) => String(row.id)),
				)}
			AND ${retentionExpiredPredicate(db, tableSpec, cutoff)} AND ${snapshotMatch} AND ${retentionDeleteGuard(db, tableSpec)}`)
				.returning({ id: sql<string>`id` }),
		);
	}
	return statements;
}

/** Recheck current references, age and fingerprint before removing a verified page. */
export async function deleteD1RetentionRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	cutoff: D1RetentionPolicyCutoff,
	observation?: { deleted: string[]; remaining: string[] },
): Promise<number> {
	const artifacts = coreTable(db, skillRunArtifacts);
	const current =
		tableSpec.tableName === "skill_run_artifacts"
			? await db
					.select({ id: artifacts.id, run_id: artifacts.runId })
					.from(artifacts)
					.where(
						anyIds(
							db,
							artifacts.id,
							rows.map((row) => String(row.id)),
						),
					)
			: [];
	const movable =
		tableSpec.tableName === "skill_run_artifacts"
			? await movableArtifactIds(db, current)
			: null;
	const deletable = movable
		? rows.filter((row) => movable.has(String(row.id)))
		: rows;
	const [first, ...rest] = buildD1RetentionDeleteStatements(
		db,
		tableSpec,
		deletable,
		cutoff,
	);
	if (observation) {
		const id = sql<string>`${tableSpec.table}.id`;
		const remaining = db
			.select({ id })
			.from(coreTable(db, tableSpec.table))
			.where(anyIds(db, id, rows.map(d1RetentionRowId)));
		const results = first
			? await db.batch([first, ...rest, remaining])
			: [await remaining];
		observation.remaining = results.pop()!.map(({ id }) => id);
		observation.deleted = results.flatMap((rows) => rows.map(({ id }) => id));
		return observation.deleted.length;
	}
	if (!first) return 0;
	const results = await db.batch([first, ...rest]);
	return results.reduce((sum, rows) => sum + rows.length, 0);
}

export interface D1RetentionBacklogEstimate {
	/** Oldest row's stored timestamp, if any rows exist. */
	oldest: JsonValue;
	/** Estimated rows older than the cutoff (rowid span x sampled density). */
	eligibleRows: number;
	/** Mean stored bytes of the 50 oldest rows (column data, no index overhead). */
	avgRowBytes: number;
	/** eligibleRows x avgRowBytes. Index entries free roughly 20-40 % more. */
	eligibleBytes: number;
}

type D1RetentionPolicyBacklogEstimate = Omit<
	D1RetentionBacklogEstimate,
	"eligibleRows" | "eligibleBytes"
> & {
	eligibleRows: number | null;
	eligibleBytes: number | null;
};

async function rowAt(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	atOrAfterRowid: number,
): Promise<{ rowid: number; ts: JsonValue } | null> {
	const [row] = (await db.all(
		sql`SELECT rowid AS rowid_value, ${tableSpec.timestamp} AS ts FROM ${tableSpec.table} WHERE rowid >= ${atOrAfterRowid} ORDER BY rowid LIMIT 1`,
	)) as Array<{ rowid_value: number; ts: JsonValue }>;
	return row ? { rowid: Number(row.rowid_value), ts: row.ts } : null;
}

export class D1RetentionEstimateDeadlineError extends Error {}

/**
 * Estimate the expired backlog with a few dozen indexed point reads: binary
 * search the rowid where rows enter the keep window, sample density at the
 * old end, and average the stored bytes of the oldest rows. Never counts or
 * scans the table. The deadline is checked before each statement; an in-flight
 * read finishes before the next check.
 */
export function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionCutoff,
	deadline?: number,
): Promise<D1RetentionBacklogEstimate>;
export function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	deadline?: number,
): Promise<D1RetentionPolicyBacklogEstimate>;
export async function estimateD1RetentionBacklog(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
	deadline = Number.POSITIVE_INFINITY,
): Promise<D1RetentionPolicyBacklogEstimate> {
	const checkDeadline = () => {
		if (Date.now() >= deadline)
			throw new D1RetentionEstimateDeadlineError(
				"retention estimate time budget exhausted",
			);
	};
	checkDeadline();
	// Mixed action windows have no monotonic rowid boundary. The indexed
	// probe can prove zero; a positive backlog stays unknown without a count.
	if (typeof cutoff === "object" || coreStore(db) === "postgres") {
		const hasExpired = await hasD1RetentionExpiredRows(db, tableSpec, cutoff);
		return {
			oldest: null,
			eligibleRows: hasExpired ? null : 0,
			avgRowBytes: 0,
			eligibleBytes: hasExpired ? null : 0,
		};
	}
	const [bounds] = (await db.all(
		sql`SELECT (SELECT min(rowid) FROM ${tableSpec.table}) AS lo, (SELECT max(rowid) FROM ${tableSpec.table}) AS hi`,
	)) as Array<{ lo: number | null; hi: number | null }>;
	const lo = bounds?.lo ?? null;
	const hi = bounds?.hi ?? null;
	if (lo === null || hi === null) {
		return { oldest: null, eligibleRows: 0, avgRowBytes: 0, eligibleBytes: 0 };
	}
	checkDeadline();
	const first = await rowAt(db, tableSpec, lo);
	if (!first || !isD1RetentionExpired(tableSpec, first.ts, cutoff)) {
		return {
			oldest: first?.ts ?? null,
			eligibleRows: 0,
			avgRowBytes: 0,
			eligibleBytes: 0,
		};
	}
	// Smallest rowid whose row is inside the keep window (hi + 1 if none).
	// Invariant: every row below `left` is expired; no row at or after `right`
	// is expired.
	let left = first.rowid + 1;
	let right = hi + 1;
	for (let probe = 0; probe < 64 && left < right; probe++) {
		const mid = Math.floor((left + right) / 2);
		checkDeadline();
		const row = await rowAt(db, tableSpec, mid);
		if (!row || row.rowid >= right) {
			right = mid;
		} else if (isD1RetentionExpired(tableSpec, row.ts, cutoff)) {
			left = row.rowid + 1;
		} else {
			right = row.rowid;
		}
	}
	const boundary = left;
	const span = Math.max(0, boundary - lo);
	const window = Math.min(span, 1000);
	checkDeadline();
	const [density] = (await db.all(
		sql`SELECT count(*) AS n FROM ${tableSpec.table} WHERE rowid >= ${lo} AND rowid < ${lo + window}`,
	)) as Array<{ n: number }>;
	const live = window > 0 ? Number(density?.n ?? 0) / window : 0;
	const columnNames = Object.values(getColumns(tableSpec.table)).map(
		(column) => (column as AnySQLiteColumn).name,
	);
	const lengthExpression = sql.join(
		columnNames.map(
			(name) => sql`coalesce(length(CAST(${sql.identifier(name)} AS BLOB)), 0)`,
		),
		sql` + `,
	);
	checkDeadline();
	const [sample] = (await db.all(
		sql`SELECT avg(row_bytes) AS avg_bytes FROM (SELECT ${lengthExpression} AS row_bytes FROM ${tableSpec.table} ORDER BY rowid LIMIT ${D1_RETENTION_SAMPLE_ROWS})`,
	)) as Array<{ avg_bytes: number | null }>;
	const avgRowBytes = Math.round(Number(sample?.avg_bytes ?? 0));
	const eligibleRows = Math.round(span * live);
	return {
		oldest: first.ts,
		eligibleRows,
		avgRowBytes,
		eligibleBytes: eligibleRows * avgRowBytes,
	};
}

export interface D1RetentionRunRecord {
	tableName: string;
	ranAt: string;
	report: Record<string, JsonValue>;
	archivedRows: number;
	deletedRows: number;
}

export async function recordD1RetentionRun(
	db: DbQueryClient,
	record: D1RetentionRunRecord,
): Promise<void> {
	await db
		.update(coreTable(db, d1RetentionPolicies))
		.set({
			lastRunAt: record.ranAt,
			lastReport: record.report,
			archivedRowsTotal: sql`${d1RetentionPolicies.archivedRowsTotal} + ${record.archivedRows}`,
			deletedRowsTotal: sql`${d1RetentionPolicies.deletedRowsTotal} + ${record.deletedRows}`,
			updatedAt: record.ranAt,
		})
		.where(eq(d1RetentionPolicies.tableName, record.tableName));
}

// ============================================================================
// Copy to the logs database (`move_to_logs_db`)
// ============================================================================

/** The text primary key every logs-database table carries. */
const LOGS_ID_COLUMN = "id";

/**
 * JSON characters one copy statement carries in its single bound parameter. A row
 * larger than this is copied alone with one bound parameter per column.
 */
export const D1_LOGS_COPY_STATEMENT_BYTES = 256 * 1024;
/** JSON characters one logs-database batch carries; a larger page takes more batches. */
const D1_LOGS_COPY_BATCH_BYTES = 1024 * 1024;

function tableColumnNames(tableSpec: D1RetentionTableSpec): string[] {
	return Object.values(getColumns(tableSpec.table))
		.filter((column) => !(column as AnySQLiteColumn).generated)
		.map((column) => (column as AnySQLiteColumn).name);
}

function rowValue(row: D1RetentionRow, column: string): JsonValue {
	const value = row[column];
	return value === undefined ? null : value;
}

/**
 * Make audit copies and archives independent of the source's dictionary.
 * Keep the original fingerprint: deletion must still compare the compact source.
 * No destination dictionary is needed, including after logs-store rotation.
 */
export async function expandD1RetentionAuditRefs(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: D1RetentionRow[],
): Promise<D1RetentionRow[]> {
	const auditMetadataRefs = coreTable(db, schemaAuditMetadataRefs);
	if (tableSpec.tableName !== "audit_events") return rows;
	const pending = rows.map((row) => {
		if (typeof row.metadata !== "string") return null;
		const metadata = JSON.parse(row.metadata) as Record<
			string,
			JsonValue
		> | null;
		if (!metadata || metadata._r === undefined) return null;
		const refs = metadata._r;
		if (typeof refs !== "object" || refs === null || Array.isArray(refs))
			throw new Error(`Invalid audit metadata references: ${row.id}`);
		return { row, metadata, refs };
	});
	const byOrganization = new Map<string, Set<string>>();
	for (const item of pending) {
		if (!item) continue;
		const organizationId = String(item.row.organization_id);
		const refs = byOrganization.get(organizationId) ?? new Set<string>();
		for (const key of ["a", "c"]) {
			const ref = item.refs[key];
			if (ref === undefined) continue;
			if (typeof ref !== "string")
				throw new Error(`Invalid audit metadata reference: ${item.row.id}`);
			refs.add(ref);
		}
		byOrganization.set(organizationId, refs);
	}
	const mappings = new Map<string, typeof auditMetadataRefs.$inferSelect>();
	for (const [organizationId, refs] of byOrganization) {
		if (refs.size === 0) continue;
		const found = await db.select().from(auditMetadataRefs)
			.where(sql`${auditMetadataRefs.organizationId} = ${organizationId}
				AND ${anyIds(db, auditMetadataRefs.ref, [...refs])}`);
		for (const mapping of found)
			mappings.set(`${organizationId}\0${mapping.ref}`, mapping);
	}
	return rows.map((row, index) => {
		const item = pending[index];
		if (!item) return row;
		const metadata = { ...item.metadata };
		const refs = { ...item.refs };
		for (const [refKey, key, kind] of [
			["a", "appId", "app"],
			["c", "clientId", "client"],
		] as const) {
			const ref = refs[refKey];
			if (ref === undefined) continue;
			const mapping = mappings.get(`${row.organization_id}\0${ref}`);
			if (!mapping || mapping.kind !== kind)
				throw new Error(`Missing audit metadata reference: ${ref}`);
			if (metadata[key] !== undefined && metadata[key] !== mapping.value)
				throw new Error(`Conflicting audit metadata reference: ${ref}`);
			metadata[key] = mapping.value;
			delete refs[refKey];
		}
		if (Object.keys(refs).length === 0) delete metadata._r;
		else metadata._r = refs;
		return { ...row, metadata: JSON.stringify(metadata) };
	});
}

export interface D1LogsCopyStatement {
	query: SQL;
	/** JSON characters the statement binds, for batch sizing. */
	bytes: number;
}

/**
 * `INSERT OR IGNORE` statements that copy raw rows (as `readD1RetentionPage`
 * returned them, JSON columns still text) into the logs database. Rows travel
 * as one JSON array parameter per statement, each row a positional array of
 * column values, expanded with `json_each`. Insert-or-ignore makes a resumed
 * run idempotent: a row copied before a crash is left as it is, and the
 * read-back check still compares it with the source.
 */
export function buildD1LogsCopyStatements(
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
): D1LogsCopyStatement[] {
	const columns = tableColumnNames(tableSpec);
	const columnList = sql.join(
		columns.map((name) => sql.identifier(name)),
		sql`, `,
	);
	const extract = sql.join(
		columns.map((_, index) => sql.raw(`json_extract(value, '$[${index}]')`)),
		sql`, `,
	);
	const statements: D1LogsCopyStatement[] = [];
	let group: string[] = [];
	let groupBytes = 0;
	const flush = () => {
		if (group.length === 0) return;
		const json = `[${group.join(",")}]`;
		statements.push({
			query: sql`INSERT OR IGNORE INTO ${tableSpec.table} (${columnList}) SELECT ${extract} FROM json_each(${json})`,
			bytes: json.length,
		});
		group = [];
		groupBytes = 0;
	};
	for (const row of rows) {
		const values = columns.map((name) => rowValue(row, name));
		const json = JSON.stringify(values);
		if (json.length > D1_LOGS_COPY_STATEMENT_BYTES) {
			// Bound column by column: no single parameter grows past the value itself.
			statements.push({
				query: sql`INSERT OR IGNORE INTO ${tableSpec.table} (${columnList}) VALUES (${sql.join(
					values.map((value) => sql`${value}`),
					sql`, `,
				)})`,
				bytes: json.length,
			});
			continue;
		}
		if (groupBytes + json.length > D1_LOGS_COPY_STATEMENT_BYTES) flush();
		group.push(json);
		groupBytes += json.length + 1;
	}
	flush();
	return statements;
}

/**
 * Copy rows into the logs database and read them back by id. The read-back
 * rides the last copy batch (one round trip for a typical page), so it sees
 * exactly what the committed batch wrote. Returns the logs rows keyed by id
 * for `verifyD1LogsCopy`.
 */
export async function copyD1RetentionRowsToLogs(
	logsDb: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	observation?: { before: Set<string> | null },
): Promise<Map<string, Record<string, JsonValue>>> {
	const ids = JSON.stringify(rows.map(d1RetentionRowId));
	const id = sql.identifier(LOGS_ID_COLUMN);
	const cohort = sql`${id} IN (SELECT value FROM json_each(${ids}))`;
	const batches: D1LogsCopyStatement[][] = [[]];
	let batchBytes = 0;
	for (const statement of buildD1LogsCopyStatements(tableSpec, rows)) {
		const current = batches[batches.length - 1] ?? [];
		if (
			current.length > 0 &&
			batchBytes + statement.bytes > D1_LOGS_COPY_BATCH_BYTES
		) {
			batches.push([statement]);
			batchBytes = statement.bytes;
		} else {
			current.push(statement);
			batchBytes += statement.bytes;
		}
	}
	let copied: Array<Record<string, JsonValue>> = [];
	for (const [index, batch] of batches.entries()) {
		const measureBefore = index === 0 && observation?.before === null;
		const readBack = index === batches.length - 1;
		// Both observations ride the existing copy batches. Keep the first
		// successful baseline if a subsequent batch is retried.
		const queries: BatchItem<"sqlite">[] = batch.map((statement) =>
			logsDb.run(statement.query),
		);
		if (measureBefore)
			queries.unshift(
				logsDb
					.select({ id: sql<string>`${id}`.as("id") })
					.from(tableSpec.table)
					.where(cohort),
			);
		if (readBack)
			queries.push(
				logsDb.all<Record<string, JsonValue>>(
					sql`SELECT * FROM ${tableSpec.table} WHERE ${cohort}`,
				),
			);
		const [first, ...rest] = queries;
		if (!first) continue;
		const results = await logsDb.batch([first, ...rest]);
		if (measureBefore && observation) {
			observation.before = new Set(
				(results[0] as Array<{ id: string }>).map(({ id }) => id),
			);
		}
		if (readBack)
			copied = results[results.length - 1] as Array<Record<string, JsonValue>>;
	}
	return new Map(copied.map((row) => [String(row[LOGS_ID_COLUMN]), row]));
}

export interface D1LogsCopyVerification {
	/** Source ids with no row in the logs database. */
	missing: string[];
	/**
	 * Source ids whose logs-database row differs in at least one column. A
	 * mismatch is a divergent earlier copy retention must never rewrite — the
	 * caller archives the source row to R2 before deleting it, so both
	 * versions survive in different stores.
	 */
	mismatched: string[];
	/** Columns that differ, keyed by mismatched id, for repair evidence. */
	divergentColumns: Record<string, string[]>;
}

/** Every source column must read back identical from the logs database. */
export function verifyD1LogsCopy(
	tableSpec: D1RetentionTableSpec,
	source: readonly D1RetentionRow[],
	copied: ReadonlyMap<string, Record<string, JsonValue>>,
): D1LogsCopyVerification {
	const columns = tableColumnNames(tableSpec);
	const result: D1LogsCopyVerification = {
		missing: [],
		mismatched: [],
		divergentColumns: {},
	};
	for (const row of source) {
		const id = String(rowValue(row, LOGS_ID_COLUMN));
		const copy = copied.get(id);
		if (!copy) {
			result.missing.push(id);
			continue;
		}
		const divergent = columns.filter(
			(column) => rowValue(row, column) !== (copy[column] ?? null),
		);
		if (divergent.length > 0) {
			result.mismatched.push(id);
			result.divergentColumns[id] = divergent;
		}
	}
	return result;
}

/** The source id of a raw retention row. */
export function d1RetentionRowId(row: D1RetentionRow): string {
	return String(rowValue(row, LOGS_ID_COLUMN));
}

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
