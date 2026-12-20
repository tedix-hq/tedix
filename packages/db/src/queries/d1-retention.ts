import { eq, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { widgetEvents } from "../schema/analytics";
import { auditEvents } from "../schema/audit-events";
import { billingUsageQuarantines } from "../schema/billing-usage";
import { skillRunArtifacts } from "../schema/cognitive";
import {
	KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import {
	D1_RETENTION_MODES,
	d1RetentionPolicies,
	type D1RetentionPolicyRow,
} from "../schema/d1-retention";
import { externalAgentAttributions } from "../schema/external-agent-identity";
import { kernelRequestEvents } from "../schema/kernel-requests";
import { LOGS_DB_TABLE_NAMES } from "../schema/logs-db";
import { platformCronExecutions } from "../schema/platform-cron-executions";
import { providerExecutionAttempts } from "../schema/provider-executions";
import { siteReconciliationRuns } from "../schema/site-reconciliation";
import { tediCallCosts, tediUsageEvents } from "../schema/tedi-usage";
import { workflowRunLedger } from "../schema/workflow-runs";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import { EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS } from "./external-agent-identity/attribution";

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
		KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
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

export function auditRetentionRanges(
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

export function retentionExpiredPredicate(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
): SQL {
	if (typeof cutoff !== "object")
		return sql`${tableSpec.timestamp} < ${tableSpec.format === "epoch_seconds" ? retentionTimestamp(db, Number(cutoff)) : sql`${cutoff}`}`;
	return sql`(${sql.join(auditRetentionRanges(db, cutoff), sql` OR `)})`;
}

export function retentionTimestamp(db: DbQueryClient, seconds: number): SQL {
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
