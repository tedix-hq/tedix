import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { widgetEvents } from "../schema/analytics";
import { auditEvents } from "../schema/audit-events";
import { billingUsageQuarantines } from "../schema/billing-usage";
import { skillRunArtifacts } from "../schema/cognitive";
import { externalAgentAttributions } from "../schema/external-agent-identity";
import { kernelRequestEvents } from "../schema/kernel-requests";
import { LOGS_DB_TABLE_NAMES } from "../schema/logs-db";
import { platformCronExecutions } from "../schema/platform-cron-executions";
import { providerExecutionAttempts } from "../schema/provider-executions";
import {
	KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { siteReconciliationRuns } from "../schema/site-reconciliation";
import { tediCallCosts, tediUsageEvents } from "../schema/tedi-usage";
import { workflowRunLedger } from "../schema/workflow-runs";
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
