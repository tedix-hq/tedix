/**
 * Tables the logs database (`LOGS_DB` binding) holds.
 *
 * The logs database is a second D1 that takes the append-only log classes out
 * of the main database. It holds the SAME table definitions as the main
 * database (the query modules run the same statements against either store),
 * minus foreign keys: its parent tables (organizations, tedis, skill_runs)
 * stay in the main database.
 *
 * What lands here and how:
 * - `audit_events`: known MCP execution telemetry is written here directly
 *   when the binding is present (`queries/audit.ts`). Access denials, payments,
 *   unknown actions and main-database batch audit stay in the main database.
 * - `tedi_runtime_events`, `kernel_runtime_events`, `skill_run_artifacts`:
 *   new rows stay in the main database, because the runtime joins, cause-bound
 *   inserts and compare-and-set reads need them there. The retention job's
 *   `move_to_logs_db` mode copies rows older than the keep window here,
 *   verifies the copy, and only then removes them from the main database.
 * - `external_agent_attributions`: the guarded pilot writes verified MCP
 *   receipts without Work or review authority here after checking the core
 *   credential. Receipt lookups cover core and every bound partition.
 *
 * - `tedi_call_costs`: verified copies of eligible platform gateway receipts
 *   and settled organization calls. Core holds the source rows and the gateway
 *   uniqueness constraint.
 *
 * - `kernel_request_events`: request history past the keep window. New
 *   events stay in main, where they are inserted from their request row.
 * - `platform_cron_executions`: finished cron runs past the keep window;
 *   running rows stay in main.
 * - `tedi_usage_events`, `widget_events`, `workflow_run_ledger`: rows the
 *   nightly cleanup used to delete (30, 30 and 90 days); unfinished workflow
 *   runs stay in main.
 * - `provider_execution_attempts`, `billing_usage_quarantines`: past 90 days
 *   only after no main call cost references the execution or gateway log.
 * - `site_reconciliation_runs`: past 7 days, retaining each organization's
 *   newest run and every run with findings. Reservations stay in main.
 * - `work_attempt_steps`: verified copies for explicitly selected, settled
 *   Attempts. The pilot keeps source rows in core.
 * - `app_catalog_sync_logs`, `app_catalog_health_history`: verified copies of
 *   finished catalog sync runs and health checks. Core keeps the catalog
 *   definitions, status authority and every source row; readers merge the
 *   copies by id.
 * - Event ledgers (`skill_usage_events`, `tedi_cron_executions`,
 *   `tedi_email_events`, `tedi_artifact_contribution_receipts`,
 *   `provider_event_deliveries`, the provider probe tables and
 *   `external_agent_workload_token_uses`): verified copies for one selected
 *   pilot organization (`queries/event-ledger-archive/staging.ts`). Core keeps every
 *   source row; these are not movable by the retention engine.
 *
 * Readers merge both stores through `getLogStores()` in `log-stores.ts`. The
 * checked-in DDL under `packages/db/logs-db/migrations` is derived from this
 * list; `scripts/logs-db-schema.test.ts` keeps the two in step.
 */

import {
	sqliteTable,
	integer,
	text,
	index,
	primaryKey,
	type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { getColumns, getTableName } from "drizzle-orm";
import { auditEvents } from "./audit-events";
import { auditMetadataRefs } from "./audit-metadata-refs";
import { skillRunArtifacts } from "./cognitive";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "./runtime-event-ledgers";
import { externalAgentAttributions } from "./external-agent-identity";
import { kernelRequestEvents } from "./kernel-requests";
import { platformCronExecutions } from "./platform-cron-executions";
import { providerExecutionAttempts } from "./provider-executions";
import { billingUsageQuarantines } from "./billing-usage";
import { siteReconciliationRuns } from "./site-reconciliation";
import { tediCallCosts, tediUsageEvents } from "./tedi-usage";
import { widgetEvents } from "./analytics";
import { workflowRunLedger } from "./workflow-runs";
import { workAttemptSteps } from "./work-attempt-activity";
import { skillUsageEvents } from "./cognitive";
import { tediArtifactContributionReceipts } from "./tedi-artifacts";
import { tediCronExecutions } from "./cron-executions";
import { externalAgentWorkloadTokenUses } from "./external-agent-identity";
import { providerEventDeliveries } from "./provider-events";
import {
	machineProviderProbeResults,
	providerProbeReceipts,
	providerProbeResults,
} from "./provider-probe-receipts";
import { tediEmailEvents } from "./tedi-email";
import type { AgentSessionEventRow } from "./agent-session-requests";
import type {
	appCatalogHealthHistory,
	appCatalogSyncLogs,
} from "./catalog-sync";

/**
 * Logs-local directory, never part of the main migration chain. Apply the logs
 * migrations to every binding before attaching numbered historical partitions.
 * Each logs database holds exactly one row whose bounds cover every stored
 * event (including retention backfill); logs migration 0038 creates an open
 * active row where none existed. Keep fromTs fixed; seal with an inclusive
 * toTs after writes stop. Active ranges have no upper bound, so a cached
 * active row remains safe during rotation.
 */
export const logPartition = sqliteTable("log_partition", {
	id: text("id").primaryKey(),
	state: text("state", { enum: ["active", "sealed"] }).notNull(),
	fromTs: text("from_ts").notNull(),
	toTs: text("to_ts"),
	createdAt: text("created_at").notNull(),
});

export const logDeletionFences = sqliteTable("log_deletion_fences", {
	organizationId: text("organization_id").primaryKey(),
	startedAt: text("started_at").notNull(),
});

export const logDeletedSkillRuns = sqliteTable(
	"log_deleted_skill_runs",
	{
		runId: text("run_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
	},
	(table) => [index("log_deleted_skill_runs_org_idx").on(table.organizationId)],
);

/** Active-partition routing fence for keys whose receipt must stay in core. */
export const logCoreMcpAttributionKeys = sqliteTable(
	"log_core_mcp_attribution_keys",
	{
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		targetId: text("target_id").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.organizationId, table.principalId, table.targetId],
		}),
	],
);

/** Timeline payload and original cursor coordinates. Core owns processing and replay. */
export const archivedAgentSessionEvents = sqliteTable(
	"agent_session_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness").$type<AgentSessionEventRow["harness"]>().notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		kind: text("kind").$type<AgentSessionEventRow["kind"]>().notNull(),
		sourceAt: text("source_at").notNull(),
		sequence: integer("sequence").notNull(),
		body: text("body").notNull(),
		bodyR2Key: text("body_r2_key"),
		activity: text("activity"),
	},
	(table) => [
		index("idx_agent_session_events_org_user_source_at").on(
			table.organizationId,
			table.userId,
			table.sourceAt,
			table.id,
		),
	],
);

/** Finished sync runs. Core keeps running rows and the replay guard's source. */
export const archivedCatalogSyncLogs = sqliteTable(
	"app_catalog_sync_logs",
	{
		id: text("id").primaryKey(),
		syncType: text("sync_type").notNull(),
		source:
			text("source").$type<
				(typeof appCatalogSyncLogs.$inferSelect)["source"]
			>(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		appsDiscovered: integer("apps_discovered").default(0),
		appsUpdated: integer("apps_updated").default(0),
		appsRemoved: integer("apps_removed").default(0),
		appsFailed: integer("apps_failed").default(0),
		status: text("status").default("running"),
		error: text("error"),
		details: text("details", { mode: "json" }).$type<
			(typeof appCatalogSyncLogs.$inferSelect)["details"]
		>(),
	},
	(table) => [
		index("idx_catalog_sync_logs_started").on(table.startedAt, table.id),
	],
);

/** Health checks without the catalog foreign key; core owns the app rows. */
export const archivedCatalogHealthHistory = sqliteTable(
	"app_catalog_health_history",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		checkedAt: text("checked_at").notNull(),
		status: text("status")
			.$type<(typeof appCatalogHealthHistory.$inferSelect)["status"]>()
			.notNull(),
		connectTimeMs: integer("connect_time_ms"),
		totalTimeMs: integer("total_time_ms"),
		transportUsed:
			text("transport_used").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["transportUsed"]
			>(),
		authState:
			text("auth_state").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["authState"]
			>(),
		serverVersion: text("server_version"),
		toolCount: integer("tool_count"),
		resourceCount: integer("resource_count"),
		promptCount: integer("prompt_count"),
		errorMessage: text("error_message"),
		errorClass:
			text("error_class").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["errorClass"]
			>(),
	},
	(table) => [
		index("health_history_checked_idx").on(table.checkedAt, table.id),
		index("health_history_app_checked_idx").on(
			table.catalogAppId,
			table.checkedAt,
		),
	],
);

export const LOGS_DB_TABLES: readonly SQLiteTable[] = [
	auditEvents,
	auditMetadataRefs,
	tediRuntimeEvents,
	kernelRuntimeEvents,
	skillRunArtifacts,
	externalAgentAttributions,
	tediCallCosts,
	kernelRequestEvents,
	platformCronExecutions,
	tediUsageEvents,
	workflowRunLedger,
	widgetEvents,
	providerExecutionAttempts,
	billingUsageQuarantines,
	siteReconciliationRuns,
	workAttemptSteps,
	archivedAgentSessionEvents,
	archivedCatalogSyncLogs,
	archivedCatalogHealthHistory,
	externalAgentWorkloadTokenUses,
	machineProviderProbeResults,
	providerProbeReceipts,
	providerProbeResults,
	providerEventDeliveries,
	skillUsageEvents,
	tediArtifactContributionReceipts,
	tediCronExecutions,
	tediEmailEvents,
	logPartition,
	logDeletionFences,
	logDeletedSkillRuns,
	logCoreMcpAttributionKeys,
];

export const LOGS_ORGANIZATION_TABLES = LOGS_DB_TABLES.flatMap((table) => {
	if (table === logDeletionFences || table === logDeletedSkillRuns) return [];
	const column =
		table === workAttemptSteps
			? workAttemptSteps.orgId
			: table === tediCallCosts
				? tediCallCosts.orgId
				: table === tediCronExecutions
					? tediCronExecutions.orgId
					: getColumns(table).organizationId;
	return column ? [{ table, column }] : [];
});

/** Local triggers serialize append/backfill and deletion on each partition's primary. */
export function logDeletionFenceTriggers(): string[] {
	return [
		...LOGS_ORGANIZATION_TABLES,
		{ table: skillRunArtifacts, column: skillRunArtifacts.runId },
	].flatMap(({ table, column }) => {
		const name = getTableName(table);
		const predicate =
			table === skillRunArtifacts
				? "EXISTS (SELECT 1 FROM log_deleted_skill_runs WHERE run_id = NEW.run_id)"
				: `EXISTS (SELECT 1 FROM log_deletion_fences WHERE organization_id = NEW.${column.name})`;
		return ["INSERT", "UPDATE"].map(
			(operation) =>
				`CREATE TRIGGER "${name}_organization_purge_${operation.toLowerCase()}" BEFORE ${operation} ON "${name}" WHEN ${predicate} BEGIN SELECT RAISE(ABORT, 'Organization log storage has been purged'); END;`,
		);
	});
}

/** Indexes that belong only to the logs database, not the shared main schema. */
export const LOGS_DB_INDEXES: readonly {
	table: string;
	ddl: string;
}[] = [
	{
		table: "work_attempt_steps",
		ddl: `CREATE INDEX "idx_work_attempt_steps_org" ON "work_attempt_steps" ("org_id");`,
	},
	{
		table: "audit_events",
		ddl: `CREATE INDEX "idx_audit_events_trace_timestamp" ON "audit_events" (json_extract("metadata", '$.traceId'), "timestamp");`,
	},
	{
		table: "audit_events",
		ddl: `CREATE INDEX "idx_audit_events_execution_timestamp" ON "audit_events" (json_extract("metadata", '$.executionId'), "timestamp");`,
	},
	{
		table: "audit_events",
		ddl: `CREATE INDEX "idx_audit_events_org_app_timestamp" ON "audit_events" ("organization_id", json_extract("metadata", '$.appId'), "timestamp");`,
	},
	{
		table: "audit_events",
		ddl: `CREATE INDEX "idx_audit_events_org_app_ref_timestamp" ON "audit_events" ("organization_id", json_extract("metadata", '$._r.a'), "timestamp");`,
	},
	{
		table: "audit_events",
		ddl: `CREATE INDEX "idx_audit_events_org_actor_timestamp" ON "audit_events" ("organization_id", "actor_id", "timestamp");`,
	},
	{
		table: "kernel_runtime_events",
		ddl: `CREATE INDEX "idx_kernel_runtime_events_child_created" ON "kernel_runtime_events" ("organization_id", "child_run_id", "created_at", "id");`,
	},
	{
		table: "kernel_runtime_events",
		ddl: `CREATE INDEX "idx_kernel_runtime_events_trace" ON "kernel_runtime_events" ("organization_id", "trace_id", "created_at") WHERE trace_id is not null;`,
	},
	// Dropped from main on 20 Nov 2026 to free space; the logs databases
	// keep them, so their applied migrations stay unchanged.
	{
		table: "tedi_runtime_events",
		ddl: `CREATE INDEX "idx_tedi_runtime_events_artifact" ON "tedi_runtime_events" ("artifact_id");`,
	},
	{
		table: "tedi_call_costs",
		ddl: `CREATE INDEX "idx_call_costs_source" ON "tedi_call_costs" ("tedi_id", "source", "snapshot_at");`,
	},
	// Core uses (created_at, id) for its retention cursor. Logs keep their index.
	{
		table: "tedi_call_costs",
		ddl: `CREATE INDEX "idx_call_costs_created" ON "tedi_call_costs" ("created_at");`,
	},
	{
		table: "external_agent_attributions",
		ddl: `CREATE INDEX "idx_external_agent_attribution_session" ON "external_agent_attributions" ("organization_id", "session_id", "occurred_at");`,
	},
	{
		table: "external_agent_attributions",
		ddl: `CREATE INDEX "idx_external_agent_attribution_org_occurred" ON "external_agent_attributions" ("organization_id", "occurred_at", "principal_id");`,
	},
	{
		table: "external_agent_attributions",
		ddl: `CREATE INDEX "idx_external_agent_attribution_org_principal_occurred" ON "external_agent_attributions" ("organization_id", "principal_id", "occurred_at");`,
	},
	// Dropped from main on 21 Nov 2026 as a prefix of
	// idx_tedi_runtime_events_org_unfinished; the logs databases keep it.
	{
		table: "tedi_runtime_events",
		ddl: `CREATE INDEX "idx_tedi_runtime_events_org" ON "tedi_runtime_events" ("organization_id");`,
	},
	// Event-ledger pilot pages, parity and restore read (organization, age, id).
	{
		table: "external_agent_workload_token_uses",
		ddl: `CREATE INDEX "idx_event_ledger_workload_token_uses_org_age" ON "external_agent_workload_token_uses" ("organization_id", "token_expires_at", "id");`,
	},
	{
		table: "machine_provider_probe_results",
		ddl: `CREATE INDEX "idx_event_ledger_machine_probe_results_org_age" ON "machine_provider_probe_results" ("organization_id", "expires_at", "id");`,
	},
	{
		table: "provider_probe_receipts",
		ddl: `CREATE INDEX "idx_event_ledger_probe_receipts_org_age" ON "provider_probe_receipts" ("organization_id", "expires_at", "id");`,
	},
	{
		table: "provider_probe_results",
		ddl: `CREATE INDEX "idx_event_ledger_probe_results_org_age" ON "provider_probe_results" ("organization_id", "expires_at", "id");`,
	},
	{
		table: "provider_event_deliveries",
		ddl: `CREATE INDEX "idx_event_ledger_event_deliveries_org_age" ON "provider_event_deliveries" ("organization_id", "created_at", "id");`,
	},
	{
		table: "skill_usage_events",
		ddl: `CREATE INDEX "idx_event_ledger_skill_usage_org_age" ON "skill_usage_events" ("organization_id", "created_at", "id");`,
	},
	{
		table: "tedi_artifact_contribution_receipts",
		ddl: `CREATE INDEX "idx_event_ledger_contribution_receipts_org_age" ON "tedi_artifact_contribution_receipts" ("organization_id", "created_at", "id");`,
	},
	{
		table: "tedi_cron_executions",
		ddl: `CREATE INDEX "idx_event_ledger_cron_executions_org_age" ON "tedi_cron_executions" ("org_id", "started_at", "id");`,
	},
	{
		table: "tedi_email_events",
		ddl: `CREATE INDEX "idx_event_ledger_email_events_org_age" ON "tedi_email_events" ("organization_id", "created_at", "id");`,
	},
];

/** Movable log tables for retention policy checks; excludes directory metadata. */
export const LOGS_DB_TABLE_NAMES: ReadonlySet<string> = new Set([
	"audit_events",
	"tedi_runtime_events",
	"kernel_runtime_events",
	"skill_run_artifacts",
	"external_agent_attributions",
	"tedi_call_costs",
	"kernel_request_events",
	"platform_cron_executions",
	"tedi_usage_events",
	"workflow_run_ledger",
	"widget_events",
	"provider_execution_attempts",
	"billing_usage_quarantines",
	"site_reconciliation_runs",
]);
