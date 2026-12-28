/** Platform operations: retention, cron, archive, calendars and support. */
import type { artifactReleaseReviews as d1ArtifactReleaseReviews } from "../../schema/artifact-releases";
import type {
	calendarCoordinatorConfigurations as d1CalendarCoordinatorConfigurations,
	calendarCoordinatorMutations as d1CalendarCoordinatorMutations,
} from "../../schema/calendar-coordinator";
import type {
	D1RetentionMode,
	D1RetentionPolicyRow,
} from "../../schema/d1-retention";
import type { opsAlertState as d1OpsAlertState } from "../../schema/ops-alert-state";
import type { platformCronExecutions as d1PlatformCronExecutions } from "../../schema/platform-cron-executions";
import type { workflowRunLedger as d1WorkflowRunLedger } from "../../schema/workflow-runs";
import { organizations } from "./access";
import { tediArtifacts, tedis } from "./tedis";
import { osWorkspaces } from "./workspaces";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	SupportAnswerSchema,
	SupportConfiguration,
	SupportPublicUpdateSchema,
	SupportReport,
	SupportStatusSchema,
} from "@tedix/api-contract/schemas/support";
import { sql } from "drizzle-orm";
import {
	bigint,
	foreignKey,
	index,
	jsonb,
	pgSchema,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";
import type { z } from "zod";

export const archiveLakeSchema = pgSchema("archive_lake");
/**
 * The EU archive reader's only grant. Some primaries created it by hand with
 * their own grants, so Drizzle reads it and never recreates it.
 */
export const archiveLakeWorkCompletions = archiveLakeSchema
	.view("work_completions", {
		orgId: text("org_id"),
		workItemId: text("work_item_id"),
		occurredAt: text("occurred_at"),
	})
	.existing();
export const artifactRedactionCandidates = pgTable(
	"artifact_redaction_candidates",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		parentArtifactId: text("parent_artifact_id").notNull(),
		parentContentDigest: text("parent_content_digest").notNull(),
		childArtifactId: text("child_artifact_id").notNull(),
		childContentDigest: text("child_content_digest").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		createdByMemberId: text("created_by_member_id").notNull(),
		createdByUserId: text("created_by_user_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_artifact_redaction_candidates_child").on(
			t.childArtifactId,
		),
		uniqueIndex("uniq_artifact_redaction_candidates_idempotency").on(
			t.organizationId,
			t.parentArtifactId,
			t.idempotencyKey,
		),
		index("idx_artifact_redaction_candidates_parent").on(
			t.organizationId,
			t.parentArtifactId,
			t.createdAt,
		),
		foreignKey({
			name: "artifact_redaction_candidates_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_parent_artifact_id_tedi_artifacts",
			columns: [t.parentArtifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_redaction_candidates_child_artifact_id_tedi_artifacts_",
			columns: [t.childArtifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const artifactReleaseReviews = pgTable(
	"artifact_release_reviews",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		candidateId: text("candidate_id").notNull(),
		eventType: text("event_type")
			.$type<
				NonNullable<(typeof d1ArtifactReleaseReviews.$inferSelect)["eventType"]>
			>()
			.notNull(),
		previousReviewId: text("previous_review_id").notNull(),
		targetApprovalId: text("target_approval_id"),
		childContentDigest: text("child_content_digest").notNull(),
		reviewerMemberId: text("reviewer_member_id").notNull(),
		reviewerUserId: text("reviewer_user_id").notNull(),
		reviewerDescopeUserId: text("reviewer_descope_user_id").notNull(),
		attestation: text("attestation").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_artifact_release_reviews_previous").on(
			t.candidateId,
			t.previousReviewId,
		),
		index("idx_artifact_release_reviews_candidate").on(
			t.organizationId,
			t.candidateId,
			t.createdAt,
		),
		index("idx_artifact_release_reviews_target").on(t.targetApprovalId),
		foreignKey({
			name: "artifact_release_reviews_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_release_reviews_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "artifact_release_reviews_candidate_id_artifact_redaction_candid",
			columns: [t.candidateId],
			foreignColumns: [artifactRedactionCandidates.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const auditMetadataRefs = pgTable(
	"audit_metadata_refs",
	{
		organizationId: text("organization_id").notNull(),
		ref: text("ref").notNull(),
		kind: text("kind").notNull(),
		value: text("value").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.ref] }),
		uniqueIndex("audit_metadata_refs_org_kind_value_idx").on(
			t.organizationId,
			t.kind,
			t.value,
		),
	],
);
export const d1RetentionPolicies = pgTable(
	"d1_retention_policies",
	{
		tableName: text("table_name").primaryKey(),
		mode: text("mode").$type<D1RetentionMode>().notNull().default("off"),
		keepDays: bigint("keep_days", { mode: "number" }).notNull(),
		maxRowsPerRun: bigint("max_rows_per_run", { mode: "number" })
			.notNull()
			.default(2000),
		lastRunAt: text("last_run_at"),
		lastReport:
			jsonb("last_report").$type<
				NonNullable<D1RetentionPolicyRow["lastReport"]>
			>(),
		archivedRowsTotal: bigint("archived_rows_total", { mode: "number" })
			.notNull()
			.default(0),
		deletedRowsTotal: bigint("deleted_rows_total", { mode: "number" })
			.notNull()
			.default(0),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const gatewayLogIngestionCursors = pgTable(
	"gateway_log_ingestion_cursors",
	{
		gatewayId: text("gateway_id").primaryKey(),
		lastLogCreatedAt: text("last_log_created_at").notNull(),
		lastLogId: text("last_log_id").notNull(),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [],
);
export const opsAlertState = pgTable(
	"ops_alert_state",
	{
		conditionKey: text("condition_key").primaryKey(),
		severity: text("severity").notNull(),
		metricBucket: text("metric_bucket").notNull().default("0"),
		detail: text("detail").notNull().default(""),
		status: text("status")
			.$type<NonNullable<(typeof d1OpsAlertState.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		lastNotifiedAt: text("last_notified_at"),
		notifyCount: bigint("notify_count", { mode: "number" })
			.notNull()
			.default(0),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("idx_ops_alert_state_status").on(t.status)],
);
export const platformCronCheckpoints = pgTable(
	"platform_cron_checkpoints",
	{
		scheduleId: text("schedule_id").primaryKey(),
		through: text("through").notNull(),
		cursor: jsonb("cursor").$type<{
			changedAt: string;
			key: string;
			tediId: string;
		}>(),
	},
	(t) => [],
);
export const platformCronExecutions = pgTable(
	"platform_cron_executions",
	{
		id: text("id").primaryKey(),
		scheduleId: text("schedule_id").notNull(),
		cron: text("cron").notNull(),
		scheduledAt: text("scheduled_at").notNull(),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1PlatformCronExecutions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("running"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		affectedRowCounts: jsonb("affected_row_counts")
			.$type<
				NonNullable<
					(typeof d1PlatformCronExecutions.$inferSelect)["affectedRowCounts"]
				>
			>()
			.notNull()
			.default(sql.raw("'{}'")),
		error: text("error"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_platform_cron_executions_fire").on(
			t.scheduleId,
			t.scheduledAt,
		),
		index("idx_platform_cron_executions_status_started").on(
			t.status,
			t.startedAt,
		),
		index("idx_platform_cron_executions_created").on(t.createdAt),
	],
);
export const workflowRunLedger = pgTable(
	"workflow_run_ledger",
	{
		id: text("id").primaryKey(),
		workflowType: text("workflow_type").notNull(),
		workflowId: text("workflow_id").notNull(),
		trigger: text("trigger").notNull(),
		target: text("target"),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkflowRunLedger.$inferSelect)["status"]>>()
			.notNull(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		totalCount: bigint("total_count", { mode: "number" }).default(0),
		successCount: bigint("success_count", { mode: "number" }).default(0),
		errorCount: bigint("error_count", { mode: "number" }).default(0),
		output:
			jsonb("output").$type<
				NonNullable<(typeof d1WorkflowRunLedger.$inferSelect)["output"]>
			>(),
		error: text("error"),
	},
	(t) => [
		index("workflow_run_ledger_type_started_idx").on(
			t.workflowType,
			t.startedAt,
		),
		index("workflow_run_ledger_status_started_idx").on(t.status, t.startedAt),
		index("workflow_run_ledger_workflow_id_idx").on(t.workflowId),
		index("workflow_run_ledger_started_idx").on(t.startedAt),
	],
);
export const calendarCoordinatorConfigurations = pgTable(
	"calendar_coordinator_configurations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		mode: text("mode")
			.$type<
				NonNullable<
					(typeof d1CalendarCoordinatorConfigurations.$inferSelect)["mode"]
				>
			>()
			.notNull(),
		configuration: text("configuration").notNull(),
		ownershipSeed: text("ownership_seed").notNull(),
		leaseId: text("lease_id"),
		leaseUntil: bigint("lease_until", { mode: "number" }).notNull().default(0),
		fence: bigint("fence", { mode: "number" }).notNull().default(0),
		lastReceipt: text("last_receipt"),
		lastSuccessfulReconcileAt: text("last_successful_reconcile_at"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("calendar_coordinator_workspace_idx").on(
			t.organizationId,
			t.workspaceId,
		),
		foreignKey({
			name: "calendar_coordinator_configurations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "calendar_coordinator_configurations_workspace_id_os_workspaces_",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorMirrors = pgTable(
	"calendar_coordinator_mirrors",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		sourceKey: text("source_key").notNull(),
		destinationKey: text("destination_key").notNull(),
		mirror: text("mirror").notNull(),
	},
	(t) => [
		uniqueIndex("calendar_coordinator_mirror_unique").on(
			t.configurationId,
			t.sourceKey,
			t.destinationKey,
		),
		foreignKey({
			name: "calendar_coordinator_mirrors_configuration_id_calendar_coordina",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorMutations = pgTable(
	"calendar_coordinator_mutations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		planId: text("plan_id").notNull(),
		actionId: text("action_id").notNull(),
		state: text("state")
			.$type<
				NonNullable<
					(typeof d1CalendarCoordinatorMutations.$inferSelect)["state"]
				>
			>()
			.notNull(),
		mutation: text("mutation").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("calendar_coordinator_action_unique").on(
			t.configurationId,
			t.actionId,
		),
		foreignKey({
			name: "calendar_coordinator_mutations_configuration_id_calendar_coordi",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const calendarCoordinatorPlans = pgTable(
	"calendar_coordinator_plans",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		configurationId: text("configuration_id").notNull(),
		configurationRevision: bigint("configuration_revision", {
			mode: "number",
		}).notNull(),
		plan: text("plan").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("calendar_coordinator_plan_config_idx").on(
			t.organizationId,
			t.configurationId,
		),
		foreignKey({
			name: "calendar_coordinator_plans_configuration_id_calendar_coordinato",
			columns: [t.configurationId],
			foreignColumns: [calendarCoordinatorConfigurations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const supportConfiguration = pgTable(
	"support_configuration",
	{
		id: text("id").primaryKey(),
		configuration: jsonb("configuration")
			.$type<SupportConfiguration>()
			.notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [],
);
export const supportTickets = pgTable(
	"support_tickets",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		platformOrgId: text("platform_org_id").notNull(),
		reporterKey: text("reporter_key").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		workItemId: text("work_item_id").notNull(),
		mirrorWorkItemId: text("mirror_work_item_id").notNull(),
		projectId: text("project_id").notNull(),
		report: jsonb("report").$type<SupportReport>().notNull(),
		consentReference: text("consent_reference").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		status: text("status")
			.$type<z.infer<typeof SupportStatusSchema>>()
			.notNull()
			.default("received"),
		mirrorDelivery: text("mirror_delivery", { enum: ["pending", "delivered"] })
			.notNull()
			.default("pending"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		draft: jsonb("draft").$type<z.infer<typeof SupportAnswerSchema> | null>(),
		publicUpdates: jsonb("public_updates")
			.$type<z.infer<typeof SupportPublicUpdateSchema>[]>()
			.notNull()
			.default([]),
		reporterVerification: text("reporter_verification", {
			enum: ["unconfirmed", "unblocked", "still-blocked"],
		})
			.notNull()
			.default("unconfirmed"),
		updateKeys: jsonb("update_keys").$type<string[]>().notNull().default([]),
		nextUpdateDue: text("next_update_due").notNull(),
		escalationWorkItemId: text("escalation_work_item_id"),
		interactionId: text("interaction_id"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("support_tickets_org_key").on(t.orgId, t.idempotencyKey),
		index("support_tickets_org_reporter").on(t.orgId, t.reporterKey),
		index("support_tickets_platform_due").on(t.platformOrgId, t.nextUpdateDue),
	],
);
export type SupportTicketRow = typeof supportTickets.$inferSelect;
/**
 * Originals of saved answers taken out of the tables readers use, because they
 * held billing figures. Nothing serves these rows.
 */
export const withheldRecords = pgTable(
	"withheld_records",
	{
		/** `<source>:<source key>`, so a repeated run keeps the first original. */
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		/** `<store>:<table>`, or `billing_read` for a run that read figures. */
		source: text("source").notNull(),
		sourceKey: text("source_key").notNull(),
		record: jsonb("record").$type<Record<string, JsonValue>>().notNull(),
		sourceCreatedAt: text("source_created_at").notNull(),
		withheldAt: text("withheld_at").notNull(),
	},
	(t) => [
		index("idx_withheld_records_org").on(t.organizationId),
		index("idx_withheld_records_source").on(t.source, t.id),
		index("idx_withheld_records_run").on(t.runId),
		foreignKey({
			name: "withheld_records_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
