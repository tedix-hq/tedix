/** External agents, their sessions, machines and workstations. */
import type {
	AgentSessionEventKind,
	AgentSessionEventRow,
	AgentSessionEventStatus,
	agentSessionRequests as d1AgentSessionRequests,
} from "../../schema/agent-session-requests";
import type { dispatcherHealthReports as d1DispatcherHealthReports } from "../../schema/dispatcher-health";
import type { MachineToolCallRequesterType } from "../../schema/machines";
import type { runnerThroughput as d1RunnerThroughput } from "../../schema/runner-throughput";
import type { WorkAgentSessionHarness } from "../../schema/work-agent-sessions";
import type {
	workstationLeases as d1WorkstationLeases,
	workstationParticipants as d1WorkstationParticipants,
	workstationSessions as d1WorkstationSessions,
	workstations as d1Workstations,
} from "../../schema/workstations";
import { organizations } from "./access";
import { tedis } from "./tedis";
import { workItems } from "./work";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { MACHINE_STORED_GRANT_TOOL_VALUES } from "@tedix/api-contract/schemas/machine-grants";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const agentSessionEvents = pgTable(
	"agent_session_events",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		id: text("id").notNull().unique(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness").$type<WorkAgentSessionHarness>().notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		kind: text("kind").$type<AgentSessionEventKind>().notNull(),
		body: text("body").notNull(),
		bodyR2Key: text("body_r2_key"),
		hasActivity: boolean("has_activity").notNull().default(false),
		bodyArchivedAt: text("body_archived_at"),
		activity: text("activity"),
		sourceAt: text("source_at").notNull(),
		sourceKey: text("source_key").notNull(),
		status: text("status").$type<AgentSessionEventStatus>().notNull(),
		attempts: bigint("attempts", { mode: "number" }).notNull().default(0),
		claimedAt: text("claimed_at"),
		processedAt: text("processed_at"),
		lessonReflection:
			jsonb("lesson_reflection").$type<
				NonNullable<AgentSessionEventRow["lessonReflection"]>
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
		uniqueIndex("uniq_agent_session_events_org_user_source").on(
			t.organizationId,
			t.userId,
			t.sourceKey,
		),
		index("idx_agent_session_events_org_user_sequence").on(
			t.organizationId,
			t.userId,
			t.sequence,
		),
		index("idx_agent_session_events_org_user_status").on(
			t.organizationId,
			t.userId,
			t.status,
			t.sourceAt,
		),
		index("idx_agent_session_events_org_user_source_at").on(
			t.organizationId,
			t.userId,
			t.sourceAt,
			t.id,
		),
		index("idx_agent_session_events_session_order").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
			t.status,
			t.sourceAt,
			t.id,
		),
		index("idx_agent_session_events_session_kind_order").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
			t.kind,
			t.sourceAt,
			t.sourceKey,
		),
		index("idx_agent_session_events_body_retention")
			.on(t.processedAt, t.id)
			.where(sql`${t.status} = 'processed' AND ${t.bodyArchivedAt} IS NULL`),
		index("idx_agent_session_events_body_backfill")
			.on(t.processedAt, t.id)
			.where(
				sql`${t.status} = 'processed' AND ${t.bodyArchivedAt} IS NULL AND ${t.bodyR2Key} IS NULL`,
			),
		index("idx_agent_session_events_pending_heads").on(
			t.organizationId,
			t.userId,
			t.status,
			t.harness,
			t.sessionKey,
			t.sourceAt,
			t.id,
		),
		foreignKey({
			name: "agent_session_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const agentSessionRequests = pgTable(
	"agent_session_requests",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["harness"]>
			>()
			.notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		projectId: text("project_id"),
		filingRetryAt: text("filing_retry_at"),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["kind"]>
			>()
			.notNull(),
		text: text("text").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1AgentSessionRequests.$inferSelect)["status"]>
			>()
			.notNull(),
		evidence: text("evidence"),
		turnsUnaddressed: bigint("turns_unaddressed", { mode: "number" })
			.notNull()
			.default(0),
		laneRunning: boolean("lane_running").notNull().default(false),
		lastReflectedAt: text("last_reflected_at"),
		sourceAt: text("source_at").notNull(),
		sourceKey: text("source_key").notNull(),
		statusChangedAt: text("status_changed_at").notNull(),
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
		uniqueIndex("uniq_agent_session_requests_org_user_source").on(
			t.organizationId,
			t.userId,
			t.sourceKey,
		),
		index("idx_agent_session_requests_org_user_status").on(
			t.organizationId,
			t.userId,
			t.status,
			t.sourceAt,
		),
		index("idx_agent_session_requests_org_user_session").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
		),
		index("idx_agent_session_requests_open_unfiled")
			.on(t.organizationId, t.userId, t.sourceAt)
			.where(
				sql`${t.projectId} IS NULL AND ${t.status} NOT IN ('done', 'cancelled')`,
			),
		foreignKey({
			name: "agent_session_requests_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const dispatcherHealthReports = pgTable(
	"dispatcher_health_reports",
	{
		orgId: text("org_id").notNull(),
		reporterId: text("reporter_id").notNull(),
		executor: text("executor").notNull(),
		lane: text("lane").notNull(),
		running: boolean("running").notNull(),
		observedAt: text("observed_at").notNull(),
		reportedAt: text("reported_at").notNull(),
		lastAdmissionAt: text("last_admission_at"),
		topReason: text("top_reason"),
		topReasonCount: bigint("top_reason_count", { mode: "number" }),
		duty: jsonb("duty").$type<
			NonNullable<(typeof d1DispatcherHealthReports.$inferSelect)["duty"]>
		>(),
		machineName: text("machine_name"),
		cliVersion: text("cli_version"),
		machineTools:
			jsonb("machine_tools").$type<
				NonNullable<
					(typeof d1DispatcherHealthReports.$inferSelect)["machineTools"]
				>
			>(),
		reportedBy: text("reported_by"),
		rulesSkillId: text("rules_skill_id"),
	},
	(t) => [
		primaryKey({
			columns: [t.orgId, t.reporterId, t.executor, t.lane],
		}),
		foreignKey({
			name: "dispatcher_health_reports_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const externalAgentAttributions = pgTable(
	"external_agent_attributions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		targetType: text("target_type", {
			enum: [
				"work_item_attempt",
				"work_item_event",
				"mcp_execution",
				"review",
				"commit",
			],
		}).notNull(),
		targetId: text("target_id").notNull(),
		role: text("role", {
			enum: ["executor", "reviewer", "attester"],
		}).notNull(),
		workItemId: text("work_item_id"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		occurredAt: text("occurred_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_attribution").on(
			t.organizationId,
			t.targetType,
			t.targetId,
			t.role,
			t.principalId,
		),
		uniqueIndex("uniq_external_agent_attribution_org_id").on(
			t.organizationId,
			t.id,
		),
		index("idx_external_agent_attribution_occurred").on(t.occurredAt),
		index("idx_external_agent_attribution_work_item").on(
			t.organizationId,
			t.workItemId,
		),
		index("idx_external_agent_attribution_org_principal_occurred").on(
			t.organizationId,
			t.principalId,
			t.occurredAt,
		),
		foreignKey({
			name: "external_agent_attributions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_attribution_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_attribution_work_item_org",
			columns: [t.organizationId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_attribution_target",
			sql`(length(target_id) > 0)`,
		),
	],
);
export const externalAgentBindingCleanup = pgTable(
	"external_agent_binding_cleanup",
	{
		clientRecordId: text("client_record_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		queuedAt: text("queued_at").notNull(),
		attemptedAt: text("attempted_at"),
		cleanedAt: text("cleaned_at"),
	},
	(t) => [
		index("idx_external_agent_binding_cleanup_pending").on(t.cleanedAt),
		index("idx_external_agent_binding_cleanup_principal").on(
			t.organizationId,
			t.principalId,
		),
		foreignKey({
			name: "fk_external_agent_binding_cleanup_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const externalAgentExchangeLimits = pgTable(
	"external_agent_exchange_limits",
	{
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		windowStart: bigint("window_start", { mode: "number" }).notNull(),
		requestCount: bigint("request_count", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.principalId] }),
		foreignKey({
			name: "external_agent_exchange_limits_organization_id_principal_id_ext",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_external_agent_exchange_count", sql`(request_count >= 1)`),
	],
);
export const externalAgentMcpCredentials = pgTable(
	"external_agent_mcp_credentials",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		mcpServerUrl: text("mcp_server_url").notNull(),
		status: text("status", { enum: ["active", "revoked"] })
			.notNull()
			.default("active"),
		issuedAt: text("issued_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		providerCleanupAt: text("provider_cleanup_at"),
		clientId: text("client_id"),
		scopes: jsonb("scopes").$type<string[]>(),
		providerCleanupAttemptedAt: text("provider_cleanup_attempted_at"),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_mcp_client_record").on(t.clientRecordId),
		index("idx_external_agent_mcp_credential_session").on(
			t.organizationId,
			t.principalId,
			t.sessionId,
			t.status,
		),
		foreignKey({
			name: "external_agent_mcp_credentials_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_mcp_credential_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_mcp_credential_state",
			sql`(((status = 'active'::text) AND (revoked_at IS NULL)) OR ((status = 'revoked'::text) AND (revoked_at IS NOT NULL)))`,
		),
	],
);
export const externalAgentMcpIssuanceLeases = pgTable(
	"external_agent_mcp_issuance_leases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		ownerToken: text("owner_token").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_mcp_issuance_lease_target").on(
			t.organizationId,
			t.principalId,
			t.sessionId,
			t.mcpServerId,
		),
		foreignKey({
			name: "external_agent_mcp_issuance_leases_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_mcp_issuance_lease_session_org",
			columns: [t.organizationId, t.principalId, t.sessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_external_agent_mcp_issuance_lease_expiry",
			sql`(expires_at > updated_at)`,
		),
	],
);
export const externalAgentPrincipals = pgTable(
	"external_agent_principals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		key: text("key").notNull(),
		displayName: text("display_name").notNull(),
		status: text("status", {
			enum: ["active", "suspended", "retired"],
		})
			.notNull()
			.default("active"),
		credentialBindingType: text("credential_binding_type", {
			enum: ["api_key", "github_actions_oidc", "owner_user", "aih_m2m"],
		}).notNull(),
		credentialBindingId: text("credential_binding_id").notNull(),
		createdByType: text("created_by_type", {
			enum: ["user", "api_key", "platform"],
		}).notNull(),
		createdById: text("created_by_id").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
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
		uniqueIndex("uniq_external_agent_principal_org_id").on(
			t.organizationId,
			t.id,
		),
		uniqueIndex("uniq_external_agent_principal_key").on(
			t.organizationId,
			t.key,
		),
		uniqueIndex("uniq_external_agent_credential_binding").on(
			t.organizationId,
			t.credentialBindingType,
			t.credentialBindingId,
		),
		index("idx_external_agent_principal_status").on(t.organizationId, t.status),
		foreignKey({
			name: "external_agent_principals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_external_agent_principal_binding",
			sql`(length(credential_binding_id) > 0)`,
		),
		check("chk_external_agent_principal_key", sql`(length(key) > 0)`),
	],
);
export const externalAgentReviewEvidence = pgTable(
	"external_agent_review_evidence",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		executionAttributionId: text("execution_attribution_id").notNull(),
		subjectPrincipalId: text("subject_principal_id").notNull(),
		subjectSessionId: text("subject_session_id").notNull(),
		reviewerPrincipalType: text("reviewer_principal_type", {
			enum: ["user", "certification_service", "external_agent"],
		}).notNull(),
		reviewerPrincipalId: text("reviewer_principal_id").notNull(),
		reviewerSessionId: text("reviewer_session_id"),
		targetType: text("target_type", {
			enum: ["work_item", "commit", "mcp_execution"],
		}).notNull(),
		targetId: text("target_id").notNull(),
		workItemId: text("work_item_id"),
		taskFamily: text("task_family").notNull(),
		repositoryKey: text("repository_key").notNull(),
		repositoryVersion: text("repository_version").notNull(),
		riskLevel: text("risk_level", {
			enum: ["low", "medium", "high", "critical"],
		}).notNull(),
		environment: text("environment").notNull(),
		outcome: text("outcome", {
			enum: ["success", "partial", "failure", "policy_violation"],
		}).notNull(),
		score: doublePrecision("score").notNull(),
		policyViolationSeverity: bigint("policy_violation_severity", {
			mode: "number",
		})
			.notNull()
			.default(0),
		reviewMethod: text("review_method").notNull(),
		evidenceRefs: jsonb("evidence_refs").$type<string[]>().notNull(),
		contextHash: text("context_hash").notNull(),
		resolutionStatus: text("resolution_status", {
			enum: ["open", "remediated"],
		})
			.notNull()
			.default("open"),
		resolutionEvidenceRef: text("resolution_evidence_ref"),
		resolvedByType: text("resolved_by_type", { enum: ["user", "api_key"] }),
		resolvedById: text("resolved_by_id"),
		resolvedAt: text("resolved_at"),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_review_principal_execution").on(
			t.organizationId,
			t.executionAttributionId,
			t.reviewerPrincipalType,
			t.reviewerPrincipalId,
		),
		index("idx_external_agent_review_subject_context").on(
			t.organizationId,
			t.subjectPrincipalId,
			t.taskFamily,
			t.repositoryKey,
			t.riskLevel,
		),
		foreignKey({
			name: "external_agent_review_evidence_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_execution_org",
			columns: [t.organizationId, t.executionAttributionId],
			foreignColumns: [
				externalAgentAttributions.organizationId,
				externalAgentAttributions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_subject_session",
			columns: [t.organizationId, t.subjectPrincipalId, t.subjectSessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_reviewer_session",
			columns: [t.organizationId, t.reviewerPrincipalId, t.reviewerSessionId],
			foreignColumns: [
				externalAgentSessions.organizationId,
				externalAgentSessions.principalId,
				externalAgentSessions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_review_work_item_org",
			columns: [t.organizationId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_review_context",
			sql`((length(task_family) > 0) AND (length(repository_key) > 0) AND (length(repository_version) > 0) AND (length(environment) > 0) AND (jsonb_array_length(evidence_refs) > 0))`,
		),
		check(
			"chk_external_agent_review_no_self_review",
			sql`((reviewer_principal_type <> 'external_agent'::text) OR (reviewer_principal_id <> subject_principal_id))`,
		),
		check(
			"chk_external_agent_review_outcome_coherence",
			sql`(((outcome = 'success'::text) AND (score >= (0.5)::double precision) AND (policy_violation_severity = 0)) OR ((outcome = 'partial'::text) AND (policy_violation_severity = 0)) OR ((outcome = 'failure'::text) AND (score <= (0.5)::double precision) AND (policy_violation_severity = 0)) OR ((outcome = 'policy_violation'::text) AND (score <= (0.5)::double precision) AND (policy_violation_severity >= 1)))`,
		),
		check(
			"chk_external_agent_review_principal_type",
			sql`(reviewer_principal_type = ANY (ARRAY['user'::text, 'certification_service'::text, 'external_agent'::text]))`,
		),
		check(
			"chk_external_agent_review_resolution",
			sql`(((resolution_status = 'open'::text) AND (resolution_evidence_ref IS NULL) AND (resolved_by_type IS NULL) AND (resolved_by_id IS NULL) AND (resolved_at IS NULL)) OR ((resolution_status = 'remediated'::text) AND (resolution_evidence_ref IS NOT NULL) AND (resolved_by_type IS NOT NULL) AND (resolved_by_id IS NOT NULL) AND (resolved_at IS NOT NULL)))`,
		),
		check(
			"chk_external_agent_review_score",
			sql`((score >= (0)::double precision) AND (score <= (1)::double precision) AND (policy_violation_severity >= 0) AND (policy_violation_severity <= 10))`,
		),
		check(
			"chk_external_agent_review_session_shape",
			sql`(((reviewer_principal_type = 'external_agent'::text) AND (reviewer_session_id IS NOT NULL)) OR ((reviewer_principal_type <> 'external_agent'::text) AND (reviewer_session_id IS NULL)))`,
		),
	],
);
export const externalAgentSessions = pgTable(
	"external_agent_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		externalSessionKey: text("external_session_key").notNull(),
		harness: text("harness").notNull(),
		harnessVersion: text("harness_version").notNull(),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		identitySource: text("identity_source", {
			enum: ["native", "explicit", "derived"],
		}).notNull(),
		status: text("status", { enum: ["active", "ended"] })
			.notNull()
			.default("active"),
		creditEligible: boolean("credit_eligible").notNull().default(true),
		startedAt: text("started_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		endedAt: text("ended_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_session_org_principal_id").on(
			t.organizationId,
			t.principalId,
			t.id,
		),
		uniqueIndex("uniq_external_agent_session_key").on(
			t.organizationId,
			t.harness,
			t.externalSessionKey,
		),
		index("idx_external_agent_session_principal").on(
			t.organizationId,
			t.principalId,
			t.status,
		),
		index("idx_external_agent_session_principal_started").on(
			t.organizationId,
			t.principalId,
			t.startedAt,
			t.id,
		),
		foreignKey({
			name: "external_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_session_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_session_derived_credit",
			sql`((identity_source <> 'derived'::text) OR (credit_eligible = false))`,
		),
		check(
			"chk_external_agent_session_end_state",
			sql`(((status = 'active'::text) AND (ended_at IS NULL)) OR ((status = 'ended'::text) AND (ended_at IS NOT NULL)))`,
		),
		check(
			"chk_external_agent_session_key",
			sql`(length(external_session_key) > 0)`,
		),
	],
);
export const externalAgentWorkloadTokenUses = pgTable(
	"external_agent_workload_token_uses",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		issuer: text("issuer").notNull(),
		subject: text("subject").notNull(),
		audience: text("audience").notNull(),
		jti: text("jti").notNull(),
		externalSessionKey: text("external_session_key").notNull(),
		tokenIssuedAt: text("token_issued_at").notNull(),
		tokenExpiresAt: text("token_expires_at").notNull(),
		consumedAt: text("consumed_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_external_agent_workload_issuer_jti").on(t.issuer, t.jti),
		index("idx_external_agent_workload_principal").on(
			t.organizationId,
			t.principalId,
			t.consumedAt,
		),
		foreignKey({
			name: "external_agent_workload_token_uses_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_external_agent_workload_use_principal_org",
			columns: [t.organizationId, t.principalId],
			foreignColumns: [
				externalAgentPrincipals.organizationId,
				externalAgentPrincipals.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_external_agent_workload_token_lifetime",
			sql`(token_expires_at > token_issued_at)`,
		),
	],
);
export const machineDevices = pgTable(
	"machine_devices",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		name: text("name").notNull(),
		nameKey: text("name_key").notNull(),
		keyHash: text("key_hash").notNull(),
		ownerAccount: text("owner_account").notNull(),
		linkedByUserId: text("linked_by_user_id").notNull(),
		linkedByName: text("linked_by_name"),
		linkedAt: text("linked_at").notNull(),
		lastSeenAt: text("last_seen_at"),
		revokedAt: text("revoked_at"),
		revokedByUserId: text("revoked_by_user_id"),
	},
	(t) => [
		uniqueIndex("uq_machine_devices_active_name")
			.on(t.orgId, t.nameKey)
			.where(sql`${t.revokedAt} IS NULL`),
		index("idx_machine_devices_org").on(t.orgId, t.linkedAt),
		foreignKey({
			name: "machine_devices_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_machine_devices_strings",
			sql`length(${t.name}) BETWEEN 1 AND 100 AND length(${t.keyHash}) = 64 AND (${t.linkedByName} IS NULL OR length(${t.linkedByName}) <= 200)`,
		),
	],
);
export const machineProviderProbeAuthorizations = pgTable(
	"machine_provider_probe_authorizations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		clientId: text("client_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		foreignKey({
			name: "machine_provider_probe_authorizations_organization_id_organizat",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const machineProviderProbeResults = pgTable(
	"machine_provider_probe_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		principalId: text("principal_id").notNull(),
		sessionId: text("session_id").notNull(),
		clientRecordId: text("client_record_id").notNull(),
		clientId: text("client_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("machine_provider_probe_results_org_idx").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "machine_provider_probe_results_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const machineToolGrants = pgTable(
	"machine_tool_grants",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		machineName: text("machine_name").notNull(),
		granteeType: text("grantee_type")
			.$type<MachineToolCallRequesterType>()
			.notNull(),
		granteeId: text("grantee_id").notNull(),
		tool: text("tool")
			.$type<(typeof MACHINE_STORED_GRANT_TOOL_VALUES)[number]>()
			.notNull(),
		command: text("command"),
		assignmentId: text("assignment_id"),
		profileRevision: text("profile_revision"),
		folder: text("folder"),
		grantedBy: text("granted_by").notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(t) => [
		index("idx_machine_tool_grants_grantee").on(
			t.orgId,
			t.granteeType,
			t.granteeId,
			t.expiresAt,
		),
		index("idx_machine_tool_grants_org_expires").on(t.orgId, t.expiresAt),
		foreignKey({
			name: "machine_tool_grants_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_machine_tool_grants_bounds",
			sql`(${t.command} IS NULL OR length(${t.command}) <= 500) AND (${t.folder} IS NULL OR length(${t.folder}) <= 40)`,
		),
	],
);
export const machineToolPolls = pgTable(
	"machine_tool_polls",
	{
		orgId: text("org_id").notNull(),
		machineName: text("machine_name").notNull(),
		lastPolledAt: text("last_polled_at").notNull(),
		connectionEpoch: bigint("connection_epoch", { mode: "number" })
			.notNull()
			.default(0),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.machineName] }),
		foreignKey({
			name: "machine_tool_polls_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const runnerThroughput = pgTable(
	"runner_throughput",
	{
		organizationId: text("organization_id").notNull(),
		machineName: text("machine_name").notNull(),
		hour: timestamp("hour", { withTimezone: true, mode: "date" }).notNull(),
		sourceId: text("source_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		snapshot: jsonb("snapshot")
			.$type<
				NonNullable<(typeof d1RunnerThroughput.$inferSelect)["snapshot"]>
			>()
			.notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.machineName, t.hour, t.sourceId],
		}),
		foreignKey({
			name: "runner_throughput_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workstationLeases = pgTable(
	"workstation_leases",
	{
		id: text("id").primaryKey(),
		workstationId: text("workstation_id").notNull(),
		profileId: text("profile_id")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["profileId"]>
			>()
			.notNull(),
		orgId: text("org_id"),
		workItemId: text("work_item_id"),
		attemptId: text("attempt_id"),
		repositoryPath: text("repository_path"),
		repoStartSha: text("repo_start_sha"),
		preparedStartSha: text("prepared_start_sha"),
		kernelRunId: text("kernel_run_id"),
		traceBundleId: text("trace_bundle_id"),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkstationLeases.$inferSelect)["status"]>>()
			.notNull(),
		capabilities: jsonb("capabilities")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["capabilities"]>
			>()
			.notNull()
			.default([]),
		adapters: jsonb("adapters")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["adapters"]>
			>()
			.notNull()
			.default([]),
		approvalIds: jsonb("approval_ids")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["approvalIds"]>
			>()
			.notNull()
			.default([]),
		payloadRevision: text("payload_revision"),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationLeases.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
		bodyGenerationId: text("body_generation_id"),
		bodyGenerationKind: text("body_generation_kind").$type<
			NonNullable<
				(typeof d1WorkstationLeases.$inferSelect)["bodyGenerationKind"]
			>
		>(),
		bodyGenerationStatus: text("body_generation_status").$type<
			NonNullable<
				(typeof d1WorkstationLeases.$inferSelect)["bodyGenerationStatus"]
			>
		>(),
		bodyGenerationTokenHash: text("body_generation_token_hash"),
		bodyGenerationTokenExpiresAt: text("body_generation_token_expires_at"),
		bodyGenerationExternalId: text("body_generation_external_id"),
		bodyGenerationHeartbeatAt: text("body_generation_heartbeat_at"),
		bodyInstanceId: text("body_instance_id"),
		bodyInstanceName: text("body_instance_name"),
		bodyInstanceObservedAt: text("body_instance_observed_at"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		expiresAt: text("expires_at"),
		releasedAt: text("released_at"),
	},
	(t) => [
		index("idx_workstation_leases_workstation").on(t.workstationId),
		index("idx_workstation_leases_org").on(t.orgId),
		index("idx_workstation_leases_kernel_run").on(t.kernelRunId),
		index("idx_workstation_leases_work_item").on(t.workItemId),
		index("idx_workstation_leases_attempt").on(t.attemptId),
		index("idx_workstation_leases_trace_bundle").on(t.traceBundleId),
		index("idx_workstation_leases_status").on(t.status),
		index("idx_workstation_leases_body_generation").on(t.bodyGenerationId),
		index("idx_workstation_leases_body_instance").on(t.bodyInstanceName),
		foreignKey({
			name: "workstation_leases_workstation_id_workstations_id_fk",
			columns: [t.workstationId],
			foreignColumns: [workstations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_leases_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_leases_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workstationParticipants = pgTable(
	"workstation_participants",
	{
		id: text("id").primaryKey(),
		leaseId: text("lease_id").notNull(),
		orgId: text("org_id"),
		tediId: text("tedi_id").notNull(),
		slug: text("slug"),
		role: text("role")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["role"]>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["status"]>
			>()
			.notNull(),
		permissionScopes: jsonb("permission_scopes")
			.$type<
				NonNullable<
					(typeof d1WorkstationParticipants.$inferSelect)["permissionScopes"]
				>
			>()
			.notNull()
			.default([]),
		joinedAt: text("joined_at").notNull(),
		leftAt: text("left_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationParticipants.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_workstation_participants_lease").on(t.leaseId),
		index("idx_workstation_participants_tedi").on(t.tediId),
		index("idx_workstation_participants_org").on(t.orgId),
		foreignKey({
			name: "workstation_participants_lease_id_workstation_leases_id_fk",
			columns: [t.leaseId],
			foreignColumns: [workstationLeases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_participants_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_participants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workstationSessions = pgTable(
	"workstation_sessions",
	{
		id: text("id").primaryKey(),
		leaseId: text("lease_id").notNull(),
		orgId: text("org_id"),
		participantId: text("participant_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkstationSessions.$inferSelect)["kind"]>>()
			.notNull(),
		adapter: text("adapter")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["adapter"]>
			>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["status"]>
			>()
			.notNull(),
		sessionKey: text("session_key"),
		externalId: text("external_id"),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		startedAt: text("started_at").notNull(),
		endedAt: text("ended_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkstationSessions.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_workstation_sessions_lease").on(t.leaseId),
		index("idx_workstation_sessions_participant").on(t.participantId),
		index("idx_workstation_sessions_org").on(t.orgId),
		index("idx_workstation_sessions_kind").on(t.kind),
		foreignKey({
			name: "workstation_sessions_lease_id_workstation_leases_id_fk",
			columns: [t.leaseId],
			foreignColumns: [workstationLeases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_sessions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "workstation_sessions_participant_id_workstation_participants_id",
			columns: [t.participantId],
			foreignColumns: [workstationParticipants.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workstations = pgTable(
	"workstations",
	{
		id: text("id").primaryKey(),
		profileId: text("profile_id")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["profileId"]>>()
			.notNull(),
		orgId: text("org_id"),
		status: text("status")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["status"]>>()
			.notNull(),
		seats: jsonb("seats")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["seats"]>>()
			.notNull()
			.default([]),
		capabilities: jsonb("capabilities")
			.$type<
				NonNullable<(typeof d1Workstations.$inferSelect)["capabilities"]>
			>()
			.notNull()
			.default([]),
		adapters: jsonb("adapters")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["adapters"]>>()
			.notNull()
			.default([]),
		artifactRefs: jsonb("artifact_refs")
			.$type<
				NonNullable<(typeof d1Workstations.$inferSelect)["artifactRefs"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1Workstations.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("idx_workstations_org_profile").on(t.orgId, t.profileId),
		index("idx_workstations_status").on(t.status),
		foreignKey({
			name: "workstations_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
