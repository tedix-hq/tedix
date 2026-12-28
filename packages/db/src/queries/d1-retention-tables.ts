import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { auditEvents as auditEventsTable } from "../schema-pg/tables/access";
import { widgetEvents as widgetEventsTable } from "../schema-pg/tables/apps";
import { billingUsageQuarantines as billingUsageQuarantinesTable } from "../schema-pg/tables/billing";
import { siteReconciliationRuns as siteReconciliationRunsTable } from "../schema-pg/tables/cms";
import { externalAgentAttributions as externalAgentAttributionsTable } from "../schema-pg/tables/external-agents";
import {
	kernelRuntimeEvents as kernelRuntimeEventsTable,
	kernelRequestEvents as kernelRequestEventsTable,
} from "../schema-pg/tables/kernel";
import {
	platformCronExecutions as platformCronExecutionsTable,
	workflowRunLedger as workflowRunLedgerTable,
} from "../schema-pg/tables/platform";
import { providerExecutionAttempts as providerExecutionAttemptsTable } from "../schema-pg/tables/routing";
import { skillRunArtifacts as skillRunArtifactsTable } from "../schema-pg/tables/skills";
import {
	tediRuntimeEvents as tediRuntimeEventsTable,
	tediCallCosts as tediCallCostsTable,
	tediUsageEvents as tediUsageEventsTable,
} from "../schema-pg/tables/tedis";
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

/** Rows one page reads and one delete statement names; a run moves one page per step. */
export const D1_RETENTION_PAGE_ROWS = 500;

/**
 * How a supported table stores its age.
 * - `epoch_seconds`: timestamptz on Postgres, integer Unix seconds in the logs copy.
 * - `text`: ISO-8601 or SQLite `CURRENT_TIMESTAMP` text. Both sort by date
 *   prefix, so the cutoff is compared as a `YYYY-MM-DD` day boundary.
 */
export type D1RetentionTimestampFormat = "epoch_seconds" | "text";

export interface D1RetentionTableSpec {
	tableName: string;
	/** The core Postgres table the rows leave. */
	core: PgTable;
	/** The SQLite table that holds the copied rows in a logs database. */
	table: SQLiteTable;
	/** Age column of the core table. */
	timestamp: AnyPgColumn;
	format: D1RetentionTimestampFormat;
	/** A policy window below this is raised to it. */
	minKeepDays: number;
	/** The logs database holds this table, so `move_to_logs_db` may run. */
	logsDb: boolean;
}

function spec(
	tableName: string,
	core: PgTable,
	table: SQLiteTable,
	timestamp: AnyPgColumn,
	format: D1RetentionTimestampFormat,
	minKeepDays: number,
): D1RetentionTableSpec {
	return {
		tableName,
		core,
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
		auditEventsTable,
		auditEvents,
		auditEventsTable.timestamp,
		"epoch_seconds",
		// 90 days in D1 covers incident review (decision 5c5512a5).
		90,
	),
	tedi_runtime_events: spec(
		"tedi_runtime_events",
		tediRuntimeEventsTable,
		tediRuntimeEvents,
		tediRuntimeEventsTable.createdAt,
		"text",
		14,
	),
	kernel_runtime_events: spec(
		"kernel_runtime_events",
		kernelRuntimeEventsTable,
		kernelRuntimeEvents,
		kernelRuntimeEventsTable.createdAt,
		"text",
		KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	),
	skill_run_artifacts: spec(
		"skill_run_artifacts",
		skillRunArtifactsTable,
		skillRunArtifacts,
		skillRunArtifactsTable.createdAt,
		"text",
		14,
	),
	tedi_call_costs: spec(
		"tedi_call_costs",
		tediCallCostsTable,
		tediCallCosts,
		tediCallCostsTable.createdAt,
		"text",
		// Keep the existing age floor for the finalized platform receipt pilot.
		90,
	),
	// A request's history; `listKernelRequestEvents` merges both stores.
	kernel_request_events: spec(
		"kernel_request_events",
		kernelRequestEventsTable,
		kernelRequestEvents,
		kernelRequestEventsTable.createdAt,
		"text",
		30,
	),
	// Finished runs only. The summary's last success/failure reads main, so
	// keep the 90 days the old delete kept.
	platform_cron_executions: spec(
		"platform_cron_executions",
		platformCronExecutionsTable,
		platformCronExecutions,
		platformCronExecutionsTable.createdAt,
		"text",
		90,
	),
	// Formerly deleted by the nightly cleanup at these ages; readers never
	// saw older rows, so none of them merges the logs store.
	tedi_usage_events: spec(
		"tedi_usage_events",
		tediUsageEventsTable,
		tediUsageEvents,
		tediUsageEventsTable.createdAt,
		"text",
		30,
	),
	widget_events: spec(
		"widget_events",
		widgetEventsTable,
		widgetEvents,
		widgetEventsTable.createdAt,
		"text",
		30,
	),
	workflow_run_ledger: spec(
		"workflow_run_ledger",
		workflowRunLedgerTable,
		workflowRunLedger,
		workflowRunLedgerTable.startedAt,
		"text",
		90,
	),
	// Provenance: only verified-copy moves, and only `mcp_execution` rows that
	// no review evidence cites (`attributionIsMovable`).
	external_agent_attributions: spec(
		"external_agent_attributions",
		externalAgentAttributionsTable,
		externalAgentAttributions,
		externalAgentAttributionsTable.occurredAt,
		"text",
		EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS,
	),
	provider_execution_attempts: spec(
		"provider_execution_attempts",
		providerExecutionAttemptsTable,
		providerExecutionAttempts,
		providerExecutionAttemptsTable.authorizedAt,
		"text",
		90,
	),
	billing_usage_quarantines: spec(
		"billing_usage_quarantines",
		billingUsageQuarantinesTable,
		billingUsageQuarantines,
		billingUsageQuarantinesTable.createdAt,
		"text",
		90,
	),
	site_reconciliation_runs: spec(
		"site_reconciliation_runs",
		siteReconciliationRunsTable,
		siteReconciliationRuns,
		siteReconciliationRunsTable.completedAt,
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
