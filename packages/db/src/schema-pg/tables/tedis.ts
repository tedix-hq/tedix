/** Tedis: identity, runtime, approvals, usage and growth. */
import type { GoalMetric } from "@tedix/api-contract/schemas/goal-metric";
import type { tediApprovalExecutionReceipts as d1TediApprovalExecutionReceipts } from "../../schema/approval-simulations";
import type {
	ApprovalStatus,
	tediProvisionalOutcomes as d1TediProvisionalOutcomes,
} from "../../schema/approvals";
import type { tediControlPlaneBindingHistory as d1TediControlPlaneBindingHistory } from "../../schema/control-plane-history";
import type { workspaceTemplateSets as d1WorkspaceTemplateSets } from "../../schema/control-plane-policy-packs";
import type { runtimeProfiles as d1RuntimeProfiles } from "../../schema/control-plane-runtime-profiles";
import type { tediCronExecutions as d1TediCronExecutions } from "../../schema/cron-executions";
import type { tediRoleAssignments as d1TediRoleAssignments } from "../../schema/earned-delegation-roles";
import type { tediRuntimeEvents as d1TediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import type {
	runtimeSubmissionAttempts as d1RuntimeSubmissionAttempts,
	runtimeSubmissions as d1RuntimeSubmissions,
} from "../../schema/runtime-submissions";
import type {
	TediArtifact,
	TediArtifactKind,
	tediArtifacts as d1TediArtifacts,
} from "../../schema/tedi-artifacts";
import type { tediConsoleGrants as d1TediConsoleGrants } from "../../schema/tedi-console";
import type {
	CuriositySource,
	CuriosityStatus,
} from "../../schema/tedi-curiosity-queue";
import type { tediCustomDomains as d1TediCustomDomains } from "../../schema/tedi-custom-domains";
import type {
	TediMemoryAuthorType,
	TediMemoryDocumentKind,
	TediMemoryStorePlane,
} from "../../schema/tedi-memory";
import type { tediObjectives as d1TediObjectives } from "../../schema/tedi-objectives";
import type {
	OptimizationSignalSource,
	OptimizationSignalStatus,
	OptimizationSignalType,
} from "../../schema/tedi-optimization-signals";
import type { tediRuntimeSnapshots as d1TediRuntimeSnapshots } from "../../schema/tedi-runtime";
import type { TediCallCost } from "../../schema/tedi-usage";
import type { tedis as d1Tedis } from "../../schema/tedis";
import { organizations } from "./access";
import { policyPacks, roleTemplates } from "./organizations";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const runtimeProfiles = pgTable(
	"runtime_profiles",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["scope"]>>()
			.notNull()
			.default("organization"),
		status: text("status")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		config: jsonb("config")
			.$type<NonNullable<(typeof d1RuntimeProfiles.$inferSelect)["config"]>>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_runtime_profiles_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_runtime_profiles_org").on(t.organizationId),
		index("idx_runtime_profiles_status").on(t.status),
		index("idx_runtime_profiles_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "runtime_profiles_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_profiles_supersedes_revision_id_runtime_profiles_id_fk",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_profiles_rollback_of_revision_id_runtime_profiles_id_fk",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const runtimeSubmissionAttempts = pgTable(
	"runtime_submission_attempts",
	{
		id: text("id").primaryKey(),
		submissionId: text("submission_id").notNull(),
		organizationId: text("organization_id").notNull(),
		attemptNo: bigint("attempt_no", { mode: "number" }).notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissionAttempts.$inferSelect)["status"]>
			>()
			.notNull()
			.default("started"),
		runtimeBackend:
			text("runtime_backend").$type<
				NonNullable<
					(typeof d1RuntimeSubmissionAttempts.$inferSelect)["runtimeBackend"]
				>
			>(),
		runtimeExternalId: text("runtime_external_id"),
		error: text("error"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1RuntimeSubmissionAttempts.$inferSelect)["metadata"]
				>
			>(),
		startedAt: text("started_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		heartbeatAt: text("heartbeat_at"),
		completedAt: text("completed_at"),
	},
	(t) => [
		uniqueIndex("uniq_runtime_submission_attempts_no").on(
			t.submissionId,
			t.attemptNo,
		),
		foreignKey({
			name: "runtime_submission_attempts_submission_id_runtime_submissions_i",
			columns: [t.submissionId],
			foreignColumns: [runtimeSubmissions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_submission_attempts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runtimeSubmissions = pgTable(
	"runtime_submissions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["subjectKind"]>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		idempotencyKey: text("idempotency_key"),
		sourceKind: text("source_kind")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["sourceKind"]>
			>()
			.notNull(),
		sourceProvider: text("source_provider"),
		sourceDeliveryId: text("source_delivery_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("admitted"),
		currentAttemptId: text("current_attempt_id"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		runtimeBackend:
			text("runtime_backend").$type<
				NonNullable<
					(typeof d1RuntimeSubmissions.$inferSelect)["runtimeBackend"]
				>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["metadata"]>
			>(),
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
		settledAt: text("settled_at"),
		timeoutAt: text("timeout_at"),
		phase: text("phase")
			.$type<NonNullable<(typeof d1RuntimeSubmissions.$inferSelect)["phase"]>>()
			.notNull(),
		inputAppliedAt: text("input_applied_at"),
		abortRequestedAt: text("abort_requested_at"),
		maxRetry: bigint("max_retry", { mode: "number" }).notNull().default(10),
	},
	(t) => [
		index("idx_runtime_submissions_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_runtime_submissions_org_source_created").on(
			t.organizationId,
			t.sourceKind,
			t.createdAt,
		),
		index("idx_runtime_submissions_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_runtime_submissions_run").on(t.organizationId, t.runId),
		index("idx_runtime_submissions_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_runtime_submissions_idempotency").on(
			t.organizationId,
			t.idempotencyKey,
		),
		uniqueIndex("uniq_runtime_submissions_delivery").on(
			t.organizationId,
			t.sourceProvider,
			t.sourceDeliveryId,
		),
		index("idx_runtime_submissions_created").on(t.createdAt),
		foreignKey({
			name: "runtime_submissions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "runtime_submissions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediApprovalExecutionReceipts = pgTable(
	"tedi_approval_execution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		approvalRequestId: text("approval_request_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		canonicalInputHash: text("canonical_input_hash").notNull(),
		recordHash: text("record_hash").notNull(),
		baselineFenceOutcome: text("baseline_fence_outcome")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["baselineFenceOutcome"]
				>
			>()
			.notNull(),
		outcome: text("outcome")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["outcome"]
				>
			>()
			.notNull(),
		observedResult:
			jsonb("observed_result").$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["observedResult"]
				>
			>(),
		observedError:
			jsonb("observed_error").$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["observedError"]
				>
			>(),
		providerReceiptRefs: jsonb("provider_receipt_refs")
			.$type<
				NonNullable<
					(typeof d1TediApprovalExecutionReceipts.$inferSelect)["providerReceiptRefs"]
				>
			>()
			.notNull(),
		executedAt: text("executed_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_approval_execution_receipt_idempotency").on(
			t.organizationId,
			t.approvalRequestId,
			t.idempotencyKey,
		),
		index("idx_approval_execution_receipts_request_executed").on(
			t.organizationId,
			t.approvalRequestId,
			t.executedAt,
		),
		foreignKey({
			name: "tedi_approval_execution_receipts_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_approval_execution_receipts_approval_request_id_tedi_appro",
			columns: [t.approvalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediApprovalRequests = pgTable(
	"tedi_approval_requests",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		actionType: text("action_type").notNull(),
		description: text("description").notNull(),
		payload: jsonb("payload").$type<Record<string, JsonValue>>().notNull(),
		workItemId: text("work_item_id"),
		executionStatus: text("execution_status"),
		executionDismissedAt: text("execution_dismissed_at"),
		consumedAt: text("consumed_at"),
		delegatedOwnerId: text("delegated_owner_id"),
		status: text("status").$type<ApprovalStatus>().notNull().default("pending"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		resolvedAt: text("resolved_at"),
		resolvedBy: text("resolved_by"),
		resolution: text("resolution"),
		workflowId: text("workflow_id"),
	},
	(t) => [
		index("idx_approval_requests_org_action_work_status").on(
			t.orgId,
			t.actionType,
			t.workItemId,
			t.status,
		),
		index("idx_approval_requests_execution_attention").on(
			t.orgId,
			t.status,
			t.actionType,
			t.executionDismissedAt,
			t.executionStatus,
			t.expiresAt,
		),
		index("idx_approval_requests_unconsumed").on(
			t.consumedAt,
			t.executionStatus,
			t.expiresAt,
		),
		index("idx_approval_requests_resolved").on(t.resolvedAt),
		index("idx_approval_requests_delegated_owner")
			.on(t.orgId, t.delegatedOwnerId, t.resolvedAt)
			.where(sql`${t.delegatedOwnerId} IS NOT NULL`),
		index("idx_approval_requests_org_created").on(t.orgId, t.createdAt),
		index("idx_approval_requests_org_status_created").on(
			t.orgId,
			t.status,
			t.createdAt,
		),
		index("idx_approval_requests_tedi_status").on(t.tediId, t.status),
		index("idx_approval_requests_pending_expiry")
			.on(t.expiresAt)
			.where(sql`${t.status} = 'pending'`),
		index("idx_approval_requests_open_execution")
			.on(t.executionStatus, t.expiresAt)
			.where(
				sql`${t.status} = 'approved' AND ${t.actionType} = 'mcp.tool_call' AND ${t.executionStatus} IN ('queued', 'running', 'failed') AND ${t.executionDismissedAt} IS NULL`,
			),
		index("idx_approval_requests_sequence").on(t.sequence),
		foreignKey({
			name: "tedi_approval_requests_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_approval_requests_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediArtifactContributionReceipts = pgTable(
	"tedi_artifact_contribution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		artifactId: text("artifact_id").notNull(),
		producerRuntimeEventId: text("producer_runtime_event_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id").notNull(),
		contentDigest: text("content_digest").notNull(),
		observationDigest: text("observation_digest").notNull(),
		observations: jsonb("observations").notNull(),
		completeness: text("completeness").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_tedi_artifact_contribution_receipts_artifact").on(
			t.artifactId,
		),
		index("idx_tedi_artifact_contribution_receipts_tedi_created").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifact_contribution_receipts_artifact_id_tedi_artifacts_",
			columns: [t.artifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediArtifacts = pgTable(
	"tedi_artifacts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		kind: text("kind").$type<TediArtifactKind>().notNull(),
		name: text("name").notNull(),
		mimeType: text("mime_type"),
		uri: text("uri"),
		sizeBytes: bigint("size_bytes", { mode: "number" }),
		metadata: jsonb("metadata").$type<NonNullable<TediArtifact["metadata"]>>(),
		accessClassification: text("access_classification").$type<
			NonNullable<TediArtifact["accessClassification"]>
		>(),
		contentDigest: text("content_digest"),
		producerExecutionId: text("producer_execution_id"),
		accessEnvelope: text("access_envelope"),
		publicationState:
			text("publication_state").$type<
				NonNullable<(typeof d1TediArtifacts.$inferSelect)["publicationState"]>
			>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_tedi_artifacts_org").on(t.organizationId, t.sizeBytes),
		index("idx_tedi_artifacts_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_artifacts_conversation").on(t.tediId, t.conversationId),
		index("idx_tedi_artifacts_run").on(t.tediId, t.runId),
		index("idx_tedi_artifacts_kind").on(t.tediId, t.kind),
		foreignKey({
			name: "tedi_artifacts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_artifacts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCallCosts = pgTable(
	"tedi_call_costs",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		gatewayLogId: text("gateway_log_id").notNull(),
		gatewayId: text("gateway_id").notNull(),
		snapshotAt: text("snapshot_at").notNull(),
		model: text("model").notNull(),
		provider: text("provider"),
		providerResource: text("provider_resource"),
		providerBaseUrl: text("provider_base_url"),
		deployment: text("deployment"),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		billingReservationId: text("billing_reservation_id"),
		sessionKeyHash: text("session_key_hash"),
		sessionType: text("session_type")
			.$type<TediCallCost["sessionType"]>()
			.notNull()
			.default("unattributed"),
		source: text("source").notNull().default("ai-gateway-log"),
		usageKind: text("usage_kind"),
		usageUnit: text("usage_unit"),
		usageQuantity: bigint("usage_quantity", { mode: "number" }),
		inputTokens: bigint("input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		outputTokens: bigint("output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" })
			.notNull()
			.default(0),
		cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalTokens: bigint("total_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedCostUsd: doublePrecision("estimated_cost_usd"),
		executionId: text("provider_execution_id"),
		callDurationMs: doublePrecision("call_duration_ms"),
		rawReportedCostUsd: doublePrecision("raw_reported_cost_usd"),
		rateVersionId: text("provider_rate_version_id"),
		costBasis: text("cost_basis")
			.$type<TediCallCost["costBasis"]>()
			.notNull()
			.default("unknown"),
		costReason: text("cost_reason"),
		sessionCount: bigint("session_count", { mode: "number" })
			.notNull()
			.default(0),
		success: boolean("success").notNull().default(true),
		cached: boolean("cached").notNull().default(false),
		dataQuality: text("data_quality")
			.$type<TediCallCost["dataQuality"]>()
			.notNull()
			.default("ok"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		embeddedAttribution: jsonb(
			"embedded_attribution",
		).$type<EmbeddedUsageAttribution>(),
	},
	(t) => [
		index("idx_call_costs_org").on(t.orgId, t.snapshotAt),
		index("idx_call_costs_created_id").on(t.createdAt, t.id),
		index("idx_call_costs_window").on(t.tediId, t.snapshotAt),
		index("idx_call_costs_model").on(t.tediId, t.model, t.snapshotAt),
		index("idx_call_costs_run").on(t.runId, t.snapshotAt),
		index("idx_call_costs_work_item").on(t.workItemId, t.snapshotAt),
		index("idx_call_costs_billing_reservation").on(t.billingReservationId),
		index("idx_call_costs_reservation_health").on(
			t.billingReservationId,
			t.success,
			t.orgId,
			t.gatewayLogId,
			t.snapshotAt,
		),
		index("idx_call_costs_execution").on(t.executionId),
		uniqueIndex("idx_call_costs_gateway_log_id").on(t.gatewayLogId),
		index("idx_call_costs_gateway_log_id_byte_order").on(
			sql`${t.gatewayLogId} COLLATE "C"`,
		),
		index("idx_call_costs_sequence").on(t.sequence),
		index("idx_call_costs_org_tedi_snapshot").on(
			t.orgId,
			t.tediId,
			t.snapshotAt,
		),
		foreignKey({
			name: "tedi_call_costs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_call_costs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_call_costs_provider_units_queue")
			.on(t.snapshotAt, t.gatewayLogId)
			.where(sql`(usage_kind IS NOT NULL)`),
		// Keep the gateway ids identical to directCallsWhere in
		// queries/billing/provider-key-attribution.ts.
		index("idx_call_costs_org_own_key_calls")
			.on(t.orgId, t.gatewayId, t.snapshotAt)
			.where(
				sql`${t.gatewayId} IN ('provider-key-attempt', 'provider-test', 'provider-voice', 'provider-key-skill', 'provider-document', 'aws-cloudwatch')`,
			),
		// Usage reads one period of these few calls; see
		// getOrgCallCostProvenanceGroups in queries/tedi-usage-reports.ts.
		index("idx_call_costs_org_bedrock")
			.on(t.orgId, t.snapshotAt)
			.where(sql`${t.provider} = 'aws-bedrock'`),
	],
);
export const tediControlPlaneBindingHistory = pgTable(
	"tedi_control_plane_binding_history",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<
					(typeof d1TediControlPlaneBindingHistory.$inferSelect)["kind"]
				>
			>()
			.notNull(),
		previousRevisionId: text("previous_revision_id"),
		revisionId: text("revision_id").notNull(),
		changedBy: text("changed_by"),
		changeReason: text("change_reason"),
		effectiveAt: text("effective_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_tedi_control_plane_binding_history_tedi_kind_time").on(
			t.tediId,
			t.kind,
			t.effectiveAt,
		),
		index("idx_tedi_control_plane_binding_history_org").on(t.organizationId),
		foreignKey({
			name: "tedi_control_plane_binding_history_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_control_plane_binding_history_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCronExecutions = pgTable(
	"tedi_cron_executions",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		cronName: text("cron_name").notNull(),
		fireKey: text("fire_key").notNull(),
		runId: text("run_id"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediCronExecutions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("running"),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at"),
		transitions:
			jsonb("transitions").$type<
				NonNullable<(typeof d1TediCronExecutions.$inferSelect)["transitions"]>
			>(),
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
		uniqueIndex("idx_tedi_cron_executions_fire").on(t.tediId, t.fireKey),
		index("idx_tedi_cron_executions_name_started").on(
			t.tediId,
			t.cronName,
			t.startedAt,
		),
		index("idx_tedi_cron_executions_org_started").on(t.orgId, t.startedAt),
		index("idx_tedi_cron_executions_created").on(t.createdAt),
		foreignKey({
			name: "tedi_cron_executions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_cron_executions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCuriosityQueue = pgTable(
	"tedi_curiosity_queue",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		topic: text("topic").notNull(),
		domain: text("domain").notNull(),
		reason: text("reason").notNull(),
		priority: doublePrecision("priority").notNull().default(0.5),
		source: text("source").$type<CuriositySource>().notNull(),
		status: text("status").$type<CuriosityStatus>().notNull().default("queued"),
		factsLearned: bigint("facts_learned", { mode: "number" })
			.notNull()
			.default(0),
		gapsFound: bigint("gaps_found", { mode: "number" }).notNull().default(0),
		completedAt: text("completed_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_curiosity_queue_tedi").on(t.tediId),
		index("idx_curiosity_queue_org").on(t.organizationId),
		index("idx_curiosity_queue_status").on(t.status),
		index("idx_curiosity_queue_priority").on(t.priority),
		foreignKey({
			name: "tedi_curiosity_queue_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_curiosity_queue_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediCustomDomains = pgTable(
	"tedi_custom_domains",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		hostname: text("hostname").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediCustomDomains.$inferSelect)["status"]>>()
			.default("pending"),
		sslStatus: text("ssl_status")
			.$type<
				NonNullable<(typeof d1TediCustomDomains.$inferSelect)["sslStatus"]>
			>()
			.default("pending"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_custom_domain_hostname").on(t.hostname),
		index("idx_custom_domains_tedi").on(t.tediId),
		foreignKey({
			name: "tedi_custom_domains_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediGrowthSnapshots = pgTable(
	"tedi_growth_snapshots",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		snapshotDate: text("snapshot_date").notNull(),
		metrics: jsonb("metrics")
			.$type<
				import("../../schema/tedi-growth-snapshots").GrowthSnapshotMetrics
			>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_growth_snapshot_tedi_date").on(t.tediId, t.snapshotDate),
		index("idx_growth_snapshot_org").on(t.orgId),
		foreignKey({
			name: "tedi_growth_snapshots_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_growth_snapshots_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMemoryDocuments = pgTable(
	"tedi_memory_documents",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind").$type<TediMemoryDocumentKind>().notNull(),
		name: text("name").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		revision: jsonb("revision").$type<MemoryRevision>(),
		sections: jsonb("sections").$type<Record<string, string>>(),
		description: text("description"),
		content: text("content"),
		removed: boolean("removed").notNull().default(false),
		charCount: bigint("char_count", { mode: "number" }).notNull(),
		authorType: text("author_type").$type<TediMemoryAuthorType>().notNull(),
		authorId: text("author_id").notNull(),
		changeSummary: text("change_summary").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tedi_memory_documents_version").on(
			t.organizationId,
			t.tediId,
			t.kind,
			t.name,
			t.version,
		),
		index("idx_tedi_memory_documents_tedi").on(t.tediId),
		foreignKey({
			name: "tedi_memory_documents_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_memory_documents_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMemoryStoreRoutes = pgTable(
	"tedi_memory_store_routes",
	{
		organizationId: text("organization_id").primaryKey(),
		plane: text("plane").$type<TediMemoryStorePlane>().notNull(),
		parityDigest: text("parity_digest"),
		updatedBy: text("updated_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		foreignKey({
			name: "tedi_memory_store_routes_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediObjectives = pgTable(
	"tedi_objectives",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id"),
		accountableOwnerType: text("accountable_owner_type")
			.$type<
				NonNullable<
					(typeof d1TediObjectives.$inferSelect)["accountableOwnerType"]
				>
			>()
			.notNull(),
		accountableOwnerId: text("accountable_owner_id").notNull(),
		orgId: text("org_id").notNull(),
		purposeCharterId: text("purpose_charter_id"),
		title: text("title").notNull(),
		description: text("description"),
		approach: text("approach"),
		successCriteria: text("success_criteria"),
		constraints: text("constraints"),
		type: text("type")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["type"]>>()
			.notNull()
			.default("standing"),
		status: text("status")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["status"]>>()
			.notNull()
			.default("active"),
		riskLevel: text("risk_level")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["riskLevel"]>>()
			.notNull()
			.default("medium"),
		priority: bigint("priority", { mode: "number" }).notNull().default(0),
		linkedDomains: jsonb("linked_domains")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["linkedDomains"]>
			>()
			.default([]),
		gateConfig: jsonb("gate_config")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["gateConfig"]>
			>()
			.default({}),
		budgetConfig: jsonb("budget_config")
			.$type<
				NonNullable<(typeof d1TediObjectives.$inferSelect)["budgetConfig"]>
			>()
			.default({}),
		progress: jsonb("progress")
			.$type<NonNullable<(typeof d1TediObjectives.$inferSelect)["progress"]>>()
			.default({}),
		metric: jsonb("metric").$type<GoalMetric>(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		completedAt: text("completed_at"),
	},
	(t) => [
		index("idx_objectives_status_id").on(t.status, t.id),
		index("idx_objectives_org_status_id").on(t.orgId, t.status, t.id),
		index("idx_objectives_purpose_charter").on(t.purposeCharterId),
		index("idx_objectives_tedi_status").on(t.tediId, t.status),
		index("idx_objectives_tedi_type").on(t.tediId, t.type),
		foreignKey({
			name: "tedi_objectives_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_objectives_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediOptimizationSignals = pgTable(
	"tedi_optimization_signals",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		type: text("type").$type<OptimizationSignalType>().notNull(),
		source: text("source").$type<OptimizationSignalSource>().notNull(),
		domain: text("domain").notNull(),
		evidence: jsonb("evidence").$type<string[]>().notNull(),
		suggestedAction: text("suggested_action").notNull(),
		estimatedImpact: doublePrecision("estimated_impact").notNull().default(0.5),
		estimatedEffort: doublePrecision("estimated_effort").notNull().default(0.5),
		roi: doublePrecision("roi").notNull().default(1),
		status: text("status")
			.$type<OptimizationSignalStatus>()
			.notNull()
			.default("detected"),
		resolvedAt: text("resolved_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_optimization_signals_tedi").on(t.tediId),
		index("idx_optimization_signals_org").on(t.organizationId),
		index("idx_optimization_signals_status").on(t.status),
		index("idx_optimization_signals_roi").on(t.roi),
		foreignKey({
			name: "tedi_optimization_signals_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_optimization_signals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediProvisionalOutcomes = pgTable(
	"tedi_provisional_outcomes",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["kind"]>
			>()
			.notNull(),
		title: text("title").notNull(),
		payload: jsonb("payload")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["payload"]>
			>()
			.notNull(),
		createdAt: text("created_at").notNull(),
		state: text("state")
			.$type<
				NonNullable<(typeof d1TediProvisionalOutcomes.$inferSelect)["state"]>
			>()
			.notNull()
			.default("provisional"),
		promotionApprovalRequestId: text("promotion_approval_request_id"),
		promotedAt: text("promoted_at"),
		promotedBy: text("promoted_by"),
		rolledBackAt: text("rolled_back_at"),
		rolledBackBy: text("rolled_back_by"),
		rollbackReason: text("rollback_reason"),
	},
	(t) => [
		index("idx_tedi_provisional_outcomes_org_created").on(t.orgId, t.createdAt),
		index("idx_tedi_provisional_outcomes_tedi_created").on(
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_provisional_outcomes_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_provisional_outcomes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_provisional_outcomes_promotion_approval_request_id_tedi_ap",
			columns: [t.promotionApprovalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const tediRationaleRecords = pgTable(
	"tedi_rationale_records",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		action: text("action").notNull(),
		rationale: text("rationale").notNull(),
		category: text("category").notNull().default("custom"),
		confidence: doublePrecision("confidence").notNull().default(0.5),
		evidence: jsonb("evidence")
			.$type<RationaleRecord["evidence"]>()
			.notNull()
			.default({}),
		outcome: text("outcome"),
		outcomeStatus: text("outcome_status")
			.$type<RationaleRecord["outcomeStatus"]>()
			.notNull()
			.default("pending"),
		approvalRequestId: text("approval_request_id"),
		objectiveId: text("objective_id"),
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		toolCallRefs: jsonb("tool_call_refs").$type<string[]>(),
		proofRef:
			jsonb("proof_ref").$type<NonNullable<RationaleRecord["proofRef"]>>(),
		createdAt: text("created_at").notNull(),
		completedAt: text("completed_at"),
		blameChain:
			jsonb("blame_chain").$type<NonNullable<RationaleRecord["blameChain"]>>(),
	},
	(t) => [
		index("idx_rationale_org_created").on(t.orgId, t.createdAt),
		index("idx_rationale_tedi_created").on(t.tediId, t.createdAt),
		index("idx_rationale_flywheel_window").on(t.tediId, t.orgId, t.createdAt),
		index("idx_rationale_replay").on(
			t.tediId,
			t.orgId,
			t.category,
			t.outcomeStatus,
			t.createdAt,
		),
		index("idx_rationale_category").on(t.tediId, t.category),
		index("idx_rationale_outcome").on(t.tediId, t.outcomeStatus),
		index("idx_rationale_run").on(t.runId),
		index("idx_rationale_work_item").on(t.workItemId),
		foreignKey({
			name: "tedi_rationale_records_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_rationale_records_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRoleAssignments = pgTable(
	"tedi_role_assignments",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		roleTemplateId: text("role_template_id"),
		roleKey: text("role_key").notNull(),
		roleName: text("role_name").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		careerStage: text("career_stage")
			.$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["careerStage"]>
			>()
			.notNull()
			.default("shadow"),
		assignedAt: text("assigned_at").notNull(),
		stageChangedAt: text("stage_changed_at").notNull(),
		endedAt: text("ended_at"),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		lastDecisionId: text("last_decision_id"),
		evidenceSnapshotHash: text("evidence_snapshot_hash"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1TediRoleAssignments.$inferSelect)["metadata"]>
			>(),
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
		uniqueIndex("uniq_tedi_role_assignment_instance").on(
			t.tediId,
			t.roleKey,
			t.assignedAt,
		),
		index("idx_tedi_role_assignment_org_stage").on(
			t.organizationId,
			t.careerStage,
		),
		foreignKey({
			name: "tedi_role_assignments_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_role_assignments_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_role_assignments_role_template_id_role_templates_id_fk",
			columns: [t.roleTemplateId],
			foreignColumns: [roleTemplates.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const tediRuntimeEvents = pgTable(
	"tedi_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["kind"]>>()
			.notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		toolCallId: text("tool_call_id"),
		approvalRequestId: text("approval_request_id"),
		artifactId: text("artifact_id"),
		sequence: bigint("sequence", { mode: "number" }),
		delta: text("delta"),
		payload:
			jsonb("payload").$type<
				NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["payload"]>
			>(),
		runtimeBackend: text("runtime_backend")
			.$type<
				NonNullable<(typeof d1TediRuntimeEvents.$inferSelect)["runtimeBackend"]>
			>()
			.notNull(),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<
				NonNullable<
					(typeof d1TediRuntimeEvents.$inferSelect)["runtimeMetadata"]
				>
			>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		terminalSeen: bigint("terminal_seen", { mode: "number" })
			.notNull()
			.default(0),
	},
	(t) => [
		index("idx_tedi_runtime_events_unfinished").on(
			t.terminalSeen,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_org_unfinished").on(
			t.organizationId,
			t.terminalSeen,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_created").on(t.createdAt),
		index("idx_tedi_runtime_events_global_kind_created").on(
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_runtime_events_conversation_created").on(
			t.tediId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_conversation_kind_cursor").on(
			t.tediId,
			t.conversationId,
			t.kind,
			t.createdAt,
			t.id,
		),
		index("idx_tedi_runtime_events_run_created").on(
			t.tediId,
			t.runId,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_run_kind_created").on(
			t.tediId,
			t.runId,
			t.kind,
			t.createdAt,
		),
		index("idx_tedi_runtime_events_org_run_kind_cursor").on(
			t.organizationId,
			t.tediId,
			t.runId,
			t.kind,
			t.createdAt,
			t.id,
		),
		index("idx_tedi_runtime_events_kind_created").on(
			t.tediId,
			t.kind,
			t.createdAt,
		),
		foreignKey({
			name: "tedi_runtime_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_runtime_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRuntimeLeases = pgTable(
	"tedi_runtime_leases",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		owner: text("owner").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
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
		uniqueIndex("tedi_runtime_leases_scope_unique").on(t.tediId, t.name),
		index("idx_tedi_runtime_leases_expires").on(t.expiresAt),
		foreignKey({
			name: "tedi_runtime_leases_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediRuntimeSnapshots = pgTable(
	"tedi_runtime_snapshots",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		source: text("source").notNull().default("tedi-runtime-admin"),
		runtimeStatus: text("runtime_status"),
		runtimeVersion: text("runtime_version"),
		channelStatus:
			jsonb("channel_status").$type<
				NonNullable<
					(typeof d1TediRuntimeSnapshots.$inferSelect)["channelStatus"]
				>
			>(),
		deviceStatus:
			jsonb("device_status").$type<
				NonNullable<
					(typeof d1TediRuntimeSnapshots.$inferSelect)["deviceStatus"]
				>
			>(),
		observedAt: text("observed_at").notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_runtime_snapshots_observed").on(t.tediId, t.observedAt),
		foreignKey({
			name: "tedi_runtime_snapshots_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediSecrets = pgTable(
	"tedi_secrets",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("tedi_secret_unique").on(t.tediId, t.name),
		foreignKey({
			name: "tedi_secrets_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediSessionStates = pgTable(
	"tedi_session_states",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		userId: text("user_id").notNull(),
		sessionKey: text("session_key").notNull(),
		title: text("title"),
		pinnedAt: text("pinned_at"),
		deletedAt: text("deleted_at"),
		lastSeenAt: bigint("last_seen_at", { mode: "number" }),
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
		uniqueIndex("tedi_session_states_scope_unique").on(
			t.organizationId,
			t.tediId,
			t.userId,
			t.sessionKey,
		),
		index("idx_tedi_session_states_pinned").on(t.tediId, t.userId, t.pinnedAt),
		index("idx_tedi_session_states_deleted").on(
			t.tediId,
			t.userId,
			t.deletedAt,
		),
		foreignKey({
			name: "tedi_session_states_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_session_states_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediUsageEvents = pgTable(
	"tedi_usage_events",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		eventType: text("event_type").notNull(),
		startedAt: text("started_at").notNull(),
		endedAt: text("ended_at"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		units: doublePrecision("units"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_usage_events_window").on(t.tediId, t.startedAt),
		index("idx_tedi_usage_events_created").on(t.createdAt),
		foreignKey({
			name: "tedi_usage_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tedis = pgTable(
	"tedis",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id"),
		ownerTeam: text("owner_team"),
		justification: text("justification"),
		dataSensitivity:
			text("data_sensitivity").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["dataSensitivity"]>
			>(),
		scope: text("scope")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["scope"]>>()
			.default("personal"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		displayName: text("display_name"),
		descopeUserId: text("descope_user_id"),
		descopeMcpResourceId: text("descope_mcp_resource_id"),
		externalRef: text("external_ref"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["tags"]>
		>(),
		personality: text("personality"),
		avatar: text("avatar"),
		timezone: text("timezone"),
		language: text("language"),
		installedSkills:
			jsonb("installed_skills").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["installedSkills"]>
			>(),
		installedPlugins:
			jsonb("installed_plugins").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["installedPlugins"]>
			>(),
		retiredAt: text("retired_at"),
		retiredSlug: text("retired_slug"),
		status: text("status")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["status"]>>()
			.default("provisioning"),
		billingState: text("billing_state")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["billingState"]>>()
			.default("cold"),
		workerName: text("worker_name"),
		r2BucketName: text("r2_bucket_name"),
		mcpCapabilityProfile: text("mcp_capability_profile")
			.$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["mcpCapabilityProfile"]>
			>()
			.notNull()
			.default("standard"),
		toolPolicy:
			jsonb("tool_policy").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["toolPolicy"]>
			>(),
		selfImprovementPolicy: jsonb("self_improvement_policy").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["selfImprovementPolicy"]>
		>(),
		budgets:
			jsonb("budgets").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["budgets"]>
			>(),
		quietHours:
			jsonb("quiet_hours").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["quietHours"]>
			>(),
		governanceOverride: jsonb("governance_override").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["governanceOverride"]>
		>(),
		runtimeProfileId: text("runtime_profile_id").notNull(),
		policyPackId: text("policy_pack_id"),
		workspaceTemplateSetId: text("workspace_template_set_id"),
		runtimeOverrides:
			jsonb("runtime_overrides").$type<Record<string, JsonValue>>(),
		channels:
			jsonb("channels").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["channels"]>
			>(),
		repoConfig:
			jsonb("repo_config").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["repoConfig"]>
			>(),
		runtimeState: text("runtime_state")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeState"]>>()
			.notNull()
			.default("standby"),
		lastActivityAt: text("last_activity_at"),
		lastHeartbeatAt: text("last_heartbeat_at"),
		idleSince: text("idle_since"),
		runtimeStatus: text("runtime_status")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeStatus"]>>()
			.default("unknown"),
		lastSeenAt: text("last_seen_at"),
		lastSyncAt: text("last_sync_at"),
		lastSyncResult:
			jsonb("last_sync_result").$type<
				NonNullable<(typeof d1Tedis.$inferSelect)["lastSyncResult"]>
			>(),
		lastBackupHandles: jsonb("last_backup_handles").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["lastBackupHandles"]>
		>(),
		bodyGenerationId: text("body_generation_id"),
		bodyGenerationKind: text("body_generation_kind").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["bodyGenerationKind"]>
		>(),
		bodyGenerationStatus: text("body_generation_status").$type<
			NonNullable<(typeof d1Tedis.$inferSelect)["bodyGenerationStatus"]>
		>(),
		bodyGenerationTokenHash: text("body_generation_token_hash"),
		bodyGenerationTokenExpiresAt: text("body_generation_token_expires_at"),
		bodyGenerationExternalId: text("body_generation_external_id"),
		bodyGenerationHeartbeatAt: text("body_generation_heartbeat_at"),
		runtimeKind: text("runtime_kind")
			.$type<NonNullable<(typeof d1Tedis.$inferSelect)["runtimeKind"]>>()
			.notNull()
			.default("agent"),
		isolateAgentId: text("isolate_agent_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_tedi_org_slug").on(t.organizationId, t.slug),
		uniqueIndex("uniq_tedi_slug").on(t.slug),
		// The name of the tedi's stored runtime object, live or retired.
		uniqueIndex("uniq_tedi_object_name").on(
			sql`COALESCE(isolate_agent_id, slug)`,
		),
		index("tedis_descope_user_id_idx").on(t.descopeUserId),
		uniqueIndex("tedis_body_generation_token_hash_idx").on(
			t.bodyGenerationTokenHash,
		),
		foreignKey({
			name: "tedis_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_runtime_profile_id_runtime_profiles_id_fk",
			columns: [t.runtimeProfileId],
			foreignColumns: [runtimeProfiles.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_policy_pack_id_policy_packs_id_fk",
			columns: [t.policyPackId],
			foreignColumns: [policyPacks.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedis_workspace_template_set_id_workspace_template_sets_id_fk",
			columns: [t.workspaceTemplateSetId],
			foreignColumns: [workspaceTemplateSets.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workspaceTemplateSets = pgTable(
	"workspace_template_sets",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["scope"]>
			>()
			.notNull()
			.default("organization"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["status"]>
			>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		templates: jsonb("templates")
			.$type<
				NonNullable<(typeof d1WorkspaceTemplateSets.$inferSelect)["templates"]>
			>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_workspace_template_sets_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_workspace_template_sets_org").on(t.organizationId),
		index("idx_workspace_template_sets_status").on(t.status),
		index("idx_workspace_template_sets_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "workspace_template_sets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workspace_template_sets_supersedes_revision_id_workspace_templa",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "workspace_template_sets_rollback_of_revision_id_workspace_templ",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tediConsoleGrants = pgTable(
	"tedi_console_grants",
	{
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		enabled: boolean("enabled").notNull().default(false),
		workspaceIds: jsonb("workspace_ids")
			.$type<
				NonNullable<(typeof d1TediConsoleGrants.$inferSelect)["workspaceIds"]>
			>()
			.notNull(),
		revision: text("revision").notNull(),
		grantedBy: text("granted_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.tediId] }),
		foreignKey({
			name: "tedi_console_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_console_grants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
