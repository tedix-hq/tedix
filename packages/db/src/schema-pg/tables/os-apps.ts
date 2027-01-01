/** Runtime apps, blueprints and approval rules. */
import type {
	osApprovalRules as d1OsApprovalRules,
	runtimeApprovalPolicyDecisions as d1RuntimeApprovalPolicyDecisions,
} from "../../schema/os-approval-rules";
import type {
	osBlueprintRevisions as d1OsBlueprintRevisions,
	osBlueprints as d1OsBlueprints,
} from "../../schema/os-blueprints";
import type { osGadgetExecutions as d1OsGadgetExecutions } from "../../schema/os-gadget-executions";
import type { osGadgetStateMutations as d1OsGadgetStateMutations } from "../../schema/os-gadget-state";
import type {
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../../schema/os-gadgets";
import { organizations } from "./access";
import { osWorkspaceResources, osWorkspaces } from "./workspaces";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const osApprovalPolicyRevisions = pgTable(
	"os_approval_policy_revisions",
	{
		organizationId: text("organization_id").primaryKey(),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "os_approval_policy_revisions_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osApprovalRules = pgTable(
	"os_approval_rules",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actionKind: text("action_kind").notNull(),
		subject: text("subject")
			.$type<NonNullable<(typeof d1OsApprovalRules.$inferSelect)["subject"]>>()
			.notNull()
			.default("runtime"),
		riskLevel:
			text("risk_level").$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["riskLevel"]>
			>(),
		authorityKey: text("authority_key"),
		approverType:
			text("approver_type").$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["approverType"]>
			>(),
		approverId: text("approver_id"),
		toolSlug: text("tool_slug"),
		verb: text("verb"),
		decision: text("decision")
			.$type<NonNullable<(typeof d1OsApprovalRules.$inferSelect)["decision"]>>()
			.notNull()
			.default("approve"),
		enabled: boolean("enabled").notNull().default(true),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsApprovalRules.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		disabledAt: text("disabled_at"),
		expiresAt: text("expires_at"),
		lastUsedAt: text("last_used_at"),
	},
	(t) => [
		index("os_approval_rules_org_kind_idx").on(t.organizationId, t.actionKind),
		foreignKey({
			name: "os_approval_rules_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osBlueprintRevisions = pgTable(
	"os_blueprint_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		blueprintId: text("blueprint_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		definition: text("definition").notNull(),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<
					(typeof d1OsBlueprintRevisions.$inferSelect)["createdByKind"]
				>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		publishedAt: text("published_at"),
	},
	(t) => [
		uniqueIndex("os_blueprint_revisions_blueprint_revision_unique").on(
			t.blueprintId,
			t.revision,
		),
		index("os_blueprint_revisions_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_blueprint_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_blueprint_revisions_blueprint_id_os_blueprints_id_fk",
			columns: [t.blueprintId],
			foreignColumns: [osBlueprints.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osBlueprints = pgTable(
	"os_blueprints",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsBlueprints.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		visibility: text("visibility")
			.$type<NonNullable<(typeof d1OsBlueprints.$inferSelect)["visibility"]>>()
			.notNull()
			.default("org"),
		archivedFrom:
			jsonb("archived_from").$type<
				NonNullable<(typeof d1OsBlueprints.$inferSelect)["archivedFrom"]>
			>(),
		currentRevisionId: text("current_revision_id"),
		lineage: text("lineage"),
		featuredAt: text("featured_at"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsBlueprints.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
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
	(t) => [
		uniqueIndex("os_blueprints_org_name_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "os_blueprints_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osConnectionDeliveries = pgTable(
	"os_connection_deliveries",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id").notNull(),
		providerEventId: text("provider_event_id").notNull(),
		payload: text("payload").notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		nextAttemptAt: text("next_attempt_at"),
	},
	(t) => [
		uniqueIndex("os_connection_deliveries_event_idx").on(
			t.subscriptionId,
			t.providerEventId,
		),
		index("os_connection_deliveries_next_idx").on(t.nextAttemptAt),
		foreignKey({
			name: "os_connection_deliveries_subscription_id_os_connection_subscrip",
			columns: [t.subscriptionId],
			foreignColumns: [osConnectionSubscriptions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osConnectionSubscriptions = pgTable(
	"os_connection_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		connectionInstanceId: text("connection_instance_id").notNull(),
		connectionResourceId: text("connection_resource_id").notNull(),
		eventType: text("event_type").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		pollSkillId: text("poll_skill_id"),
		pollCursorAt: text("poll_cursor_at").notNull(),
		pollCheckedAt: text("poll_checked_at").notNull().default(""),
		pollCursorId: text("poll_cursor_id").notNull().default(""),
	},
	(t) => [
		uniqueIndex("os_connection_subscriptions_filter_idx").on(
			t.organizationId,
			t.connectionResourceId,
			t.gadgetId,
			t.eventType,
		),
		index("os_connection_subscriptions_poll_idx").on(t.enabled, t.pollSkillId),
		foreignKey({
			name: "os_connection_subscriptions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_connection_subscriptions_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_connection_subscriptions_connection_resource_id_os_workspace",
			columns: [t.connectionResourceId],
			foreignColumns: [osWorkspaceResources.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetCode = pgTable(
	"os_gadget_code",
	{
		revisionId: text("revision_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		files: text("files").notNull(),
		codeLength: bigint("code_length", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		filesSha256: text("files_sha256"),
	},
	(t) => [
		index("os_gadget_code_gadget_idx").on(t.gadgetId, t.createdAt),
		index("os_gadget_code_org_idx").on(t.organizationId),
		foreignKey({
			name: "os_gadget_code_revision_id_os_gadget_revisions_id_fk",
			columns: [t.revisionId],
			foreignColumns: [osGadgetRevisions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_code_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_code_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetCodeBlobs = pgTable(
	"os_gadget_code_blobs",
	{
		organizationId: text("organization_id").notNull(),
		sha256: text("sha256").notNull(),
		files: text("files").notNull(),
		codeLength: bigint("code_length", { mode: "number" }).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.sha256] }),
		foreignKey({
			name: "os_gadget_code_blobs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetExecutions = pgTable(
	"os_gadget_executions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revisionId: text("revision_id"),
		revision: bigint("revision", { mode: "number" }),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsGadgetExecutions.$inferSelect)["status"]>
			>()
			.notNull(),
		grantedCapabilities: text("granted_capabilities").notNull(),
		policyDecision: text("policy_decision").notNull(),
		input: text("input"),
		output: text("output"),
		bodyR2Key: text("body_r2_key"),
		bodyBytes: bigint("body_bytes", { mode: "number" }),
		traceMetadata: text("trace_metadata"),
		workspaceOutputSha256: text("workspace_output_sha256"),
		error: text("error"),
		costs: text("costs"),
		evidenceRefs: text("evidence_refs"),
		runId: text("run_id"),
		workflowInstanceId: text("workflow_instance_id"),
		tediId: text("tedi_id"),
		workItemId: text("work_item_id"),
		traceBundleId: text("trace_bundle_id"),
		billingReservationId: text("billing_reservation_id"),
		approvalRequestId: text("approval_request_id"),
		runtimeEnvironment: text("runtime_environment"),
		agentSessionId: text("agent_session_id"),
		resourceAccessEnvelope: text("resource_access_envelope"),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsGadgetExecutions.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		completedAt: text("completed_at"),
	},
	(t) => [
		index("idx_os_gadget_executions_completed").on(t.completedAt),
		index("idx_os_gadget_executions_run").on(
			t.organizationId,
			t.runId,
			t.runtimeEnvironment,
		),
		index("os_gadget_executions_org_workspace_environment_idx").on(
			t.organizationId,
			t.workspaceId,
			t.runtimeEnvironment,
		),
		index("os_gadget_executions_gadget_idx").on(t.gadgetId, t.createdAt),
		foreignKey({
			name: "os_gadget_executions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_os_gadget_executions_inline_bodies")
			.on(sql`COALESCE(completed_at, created_at)`)
			.where(
				sql`((body_r2_key IS NULL) AND ((input IS NOT NULL) OR (output IS NOT NULL)) AND (status = ANY (ARRAY['completed'::text, 'failed'::text, 'canceled'::text, 'denied'::text])))`,
			),
		index("idx_os_gadget_executions_org_workspace_environment_latest").on(
			t.organizationId,
			t.workspaceId,
			t.runtimeEnvironment,
			t.completedAt,
			t.createdAt,
		),
	],
);
export const osGadgetRevisions = pgTable(
	"os_gadget_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		manifest: text("manifest").notNull(),
		sourceArtifactRef: text("source_artifact_ref"),
		note: text("note"),
		createdByKind: text("created_by_kind")
			.$type<
				NonNullable<(typeof d1OsGadgetRevisions.$inferSelect)["createdByKind"]>
			>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("os_gadget_revisions_gadget_revision_unique").on(
			t.gadgetId,
			t.revision,
		),
		index("os_gadget_revisions_org_idx").on(t.organizationId),
		index("os_gadget_revisions_card_source_org_idx")
			.on(t.organizationId, t.gadgetId, t.id)
			.where(
				sql`((${t.manifest}::jsonb #>> '{entry}') IN ('tedix:app/card-review', 'tedix:app/decision-deck') OR ((${t.manifest}::jsonb #>> '{entry}') = 'tedix:runtime/v1' AND (${t.manifest}::jsonb #>> '{config,settings,workView}') = 'deck'))`,
			),
		foreignKey({
			name: "os_gadget_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_revisions_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgets = pgTable(
	"os_gadgets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		currentRevisionId: text("current_revision_id"),
		hasRuntimeTriggers: boolean("has_runtime_triggers")
			.notNull()
			.default(false),
		hasWorkNavigation: boolean("has_work_navigation").notNull().default(false),
		triggerEnabled: jsonb("trigger_enabled")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["triggerEnabled"]>>()
			.notNull()
			.default({}),
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		createdByKind: text("created_by_kind")
			.$type<NonNullable<(typeof d1OsGadgets.$inferSelect)["createdByKind"]>>()
			.notNull(),
		createdById: text("created_by_id").notNull(),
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
	(t) => [
		uniqueIndex("os_gadgets_workspace_name_unique").on(t.workspaceId, t.name),
		index("os_gadgets_org_status_created_idx").on(
			t.organizationId,
			t.status,
			t.createdAt,
			t.id,
		),
		index("os_gadgets_status_created_idx").on(t.status, t.createdAt, t.id),
		index("os_gadgets_org_work_status_created_idx").on(
			t.organizationId,
			t.hasWorkNavigation,
			t.status,
			t.createdAt,
			t.id,
		),
		index("os_gadgets_triggers_status_created_idx").on(
			t.hasRuntimeTriggers,
			t.status,
			t.createdAt,
			t.id,
		),
		foreignKey({
			name: "os_gadgets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadgets_workspace_id_os_workspaces_id_fk",
			columns: [t.workspaceId],
			foreignColumns: [osWorkspaces.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runtimeApprovalPolicyDecisions = pgTable(
	"runtime_approval_policy_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		approvalId: text("approval_id").notNull(),
		policyRevision: bigint("policy_revision", { mode: "number" }).notNull(),
		ruleId: text("rule_id").notNull(),
		deciderType: text("decider_type")
			.$type<
				NonNullable<
					(typeof d1RuntimeApprovalPolicyDecisions.$inferSelect)["deciderType"]
				>
			>()
			.notNull(),
		deciderId: text("decider_id").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		index("runtime_approval_policy_decisions_subject_idx").on(
			t.organizationId,
			t.approvalId,
			t.policyRevision,
		),
		foreignKey({
			name: "runtime_approval_policy_decisions_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/**
 * Exact saved versions an app keeps in its own storage, such as the files of a
 * closed month. Auto-save thinning never removes a version listed here. Rows
 * are only added; they go away with the app.
 */
export const osGadgetOutputPins = pgTable(
	"os_gadget_output_pins",
	{
		organizationId: text("organization_id").notNull(),
		outputId: text("output_id").notNull(),
		revisionId: text("revision_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.outputId, t.revisionId, t.gadgetId],
		}),
		index("os_gadget_output_pins_gadget_idx").on(t.gadgetId),
		foreignKey({
			name: "os_gadget_output_pins_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_output_pins_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetState = pgTable(
	"os_gadget_state",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		key: text("key").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		value: text("value"),
		deleted: boolean("deleted").notNull(),
		accessEnvelope: text("access_envelope").notNull(),
		executionId: text("execution_id").notNull(),
		lastMutationId: text("last_mutation_id").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.gadgetId, t.key] }),
		index("os_gadget_state_workspace_idx").on(t.organizationId, t.workspaceId),
		foreignKey({
			name: "os_gadget_state_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_state_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const osGadgetStateMutations = pgTable(
	"os_gadget_state_mutations",
	{
		organizationId: text("organization_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		digest: text("digest").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1OsGadgetStateMutations.$inferSelect)["status"]>
			>()
			.notNull(),
		result: text("result"),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.gadgetId, t.idempotencyKey],
		}),
		index("os_gadget_state_mutations_created_at_idx").on(t.createdAt),
		foreignKey({
			name: "os_gadget_state_mutations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "os_gadget_state_mutations_gadget_id_os_gadgets_id_fk",
			columns: [t.gadgetId],
			foreignColumns: [osGadgets.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
