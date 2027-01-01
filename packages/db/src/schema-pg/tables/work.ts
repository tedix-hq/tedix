/** Projects, Work Items, Attempts, evidence and approvals. */
import type { workAgentSessions as d1WorkAgentSessions } from "../../schema/work-agent-sessions";
import type {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import type {
	workAttemptInspections as d1WorkAttemptInspections,
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
} from "../../schema/work-attempt-activity";
import type {
	WorkAttemptOutcome,
	WorkAttemptRuntimeState,
	workAttemptOutcomes as d1WorkAttemptOutcomes,
} from "../../schema/work-attempts";
import type { WorkBudgetMode, WorkBudgetScope } from "../../schema/work-budget";
import { WORK_HEALTH_STATUS_VALUES } from "../../schema/work-case-status";
import type {
	workCases as d1WorkCases,
	workProjectHealthJudgments as d1WorkProjectHealthJudgments,
} from "../../schema/work-cases";
import type { workDue as d1WorkDue } from "../../schema/work-due";
import type { workEvents as d1WorkEvents } from "../../schema/work-events";
import type { workEvidence as d1WorkEvidence } from "../../schema/work-evidence";
import type {
	WorkAdmission,
	WorkAdmissionDecision,
	workBudgetReservations as d1WorkBudgetReservations,
	workResourcePools as d1WorkResourcePools,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import type {
	WorkExecutorType,
	WorkItemDisposition,
	WorkItemKind,
} from "../../schema/work-item-enums";
import type { workItemSources as d1WorkItemSources } from "../../schema/work-item-sources";
import type {
	workItemComments as d1WorkItemComments,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { organizations } from "./access";
import { tediObjectives, tedis } from "./tedis";
import { keptJson, keptText, taskContract, taskText } from "../work-text";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkItemClass } from "@tedix/api-contract/schemas/work-item-record";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	numeric,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const projects = pgTable(
	"projects",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		key: text("key").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["active", "paused", "archived", "done"] })
			.notNull()
			.default("active"),
		leadTediId: text("lead_tedi_id"),
		ownerUserId: text("owner_user_id"),
		objectiveId: text("objective_id"),
		targetDate: text("target_date"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>().default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
		archivedFromStatus: text("archived_from_status", {
			enum: ["active", "paused", "done"],
		}),
	},
	(t) => [
		uniqueIndex("uniq_projects_org_id").on(t.orgId, t.id),
		uniqueIndex("uniq_projects_org_key").on(t.orgId, t.key),
		index("idx_projects_status_id").on(t.status, t.id),
		index("idx_projects_org_status_id").on(t.orgId, t.status, t.id),
		index("idx_projects_org_objective_status").on(
			t.orgId,
			t.objectiveId,
			t.status,
		),
		foreignKey({
			name: "projects_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "projects_lead_tedi_id_tedis_id_fk",
			columns: [t.leadTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "projects_objective_id_tedi_objectives_id_fk",
			columns: [t.objectiveId],
			foreignColumns: [tediObjectives.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const workAdmissions = pgTable(
	"work_admissions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: bigint("work_item_version", { mode: "number" }).notNull(),
		admissionSpecRevision: text("admission_spec_revision").notNull(),
		executorType: text("executor_type")
			.$type<WorkAdmission["executorType"]>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		decision: text("decision").$type<WorkAdmissionDecision>().notNull(),
		rejectionCode: text("rejection_code"),
		rejectionReason: text("rejection_reason"),
		rejectionKey: text("rejection_key"),
		maxCostMicros: bigint("max_cost_micros", { mode: "number" }),
		decidedAt: text("decided_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_admission_org_item_id").on(
			t.orgId,
			t.workItemId,
			t.id,
		),
		uniqueIndex("uniq_work_admission_rejection_key").on(
			t.orgId,
			t.rejectionKey,
		),
		index("idx_work_admission_executor_time").on(
			t.orgId,
			t.executorType,
			t.executorId,
			t.createdAt,
		),
		index("idx_work_admission_item_time").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
		),
		foreignKey({
			name: "work_admissions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_admission_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_work_admission_decision",
			sql`(((decision = 'admitted'::text) AND (rejection_code IS NULL) AND (rejection_reason IS NULL) AND (rejection_key IS NULL)) OR ((decision = 'rejected'::text) AND (rejection_code IS NOT NULL) AND (rejection_reason IS NOT NULL) AND (rejection_key IS NOT NULL)))`,
		),
		check(
			"chk_work_admission_identity",
			sql`(((executor_type = ANY (ARRAY['human'::text, 'tedi'::text])) AND (executor_session_id IS NULL) AND (external_session_key IS NULL)) OR ((executor_type = 'external_agent'::text) AND (executor_session_id IS NOT NULL) AND (external_session_key IS NOT NULL)))`,
		),
	],
);
export const workAgentSessions = pgTable(
	"work_agent_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness")
			.$type<
				NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["harness"]>
			>()
			.notNull(),
		sessionKey: text("session_key").notNull(),
		label: text("label").notNull().default(""),
		telemetry:
			jsonb("telemetry").$type<
				NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["telemetry"]>
			>(),
		projectId: text("project_id"),
		workItemId: text("work_item_id"),
		machineName: text("machine_name"),
		state: text("state")
			.$type<NonNullable<(typeof d1WorkAgentSessions.$inferSelect)["state"]>>()
			.notNull(),
		summary: text("summary").notNull().default(""),
		stateSince: text("state_since").notNull(),
		lastEventAt: text("last_event_at").notNull(),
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
		index("idx_work_agent_sessions_org_harness_session").on(
			t.organizationId,
			t.harness,
			t.sessionKey,
		),
		uniqueIndex("uniq_work_agent_sessions_org_user_harness_session").on(
			t.organizationId,
			t.userId,
			t.harness,
			t.sessionKey,
		),
		index("idx_work_agent_sessions_org_user_last_event").on(
			t.organizationId,
			t.userId,
			t.lastEventAt,
		),
		index("idx_work_agent_sessions_org_user_session").on(
			t.organizationId,
			t.userId,
			t.sessionKey,
		),
		index("idx_work_agent_sessions_org_project").on(
			t.organizationId,
			t.projectId,
		),
		foreignKey({
			name: "work_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workApprovalDecisions = pgTable(
	"work_approval_decisions",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		proposalId: text("proposal_id").notNull(),
		resolvedProposalVersion: bigint("resolved_proposal_version", {
			mode: "number",
		}).notNull(),
		decision: text("decision")
			.$type<
				NonNullable<(typeof d1WorkApprovalDecisions.$inferSelect)["decision"]>
			>()
			.notNull(),
		deciderType: text("decider_type")
			.$type<
				NonNullable<
					(typeof d1WorkApprovalDecisions.$inferSelect)["deciderType"]
				>
			>()
			.notNull(),
		deciderId: text("decider_id").notNull(),
		rationale: text("rationale").notNull(),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_approval_decision_proposal").on(t.proposalId),
		index("idx_work_approval_decisions_time").on(t.decidedAt),
		index("idx_work_approval_decisions_sequence").on(t.sequence),
		foreignKey({
			name: "work_approval_decisions_proposal_id_work_approval_proposals_id_",
			columns: [t.proposalId],
			foreignColumns: [workApprovalProposals.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workApprovalProposals = pgTable(
	"work_approval_proposals",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: bigint("work_item_version", { mode: "number" }).notNull(),
		authorityKey: text("authority_key").notNull(),
		action: text("action").notNull(),
		proposal: jsonb("proposal")
			.$type<
				NonNullable<(typeof d1WorkApprovalProposals.$inferSelect)["proposal"]>
			>()
			.notNull(),
		requesterType: text("requester_type")
			.$type<
				NonNullable<
					(typeof d1WorkApprovalProposals.$inferSelect)["requesterType"]
				>
			>()
			.notNull(),
		requesterId: text("requester_id").notNull(),
		requesterSessionId: text("requester_session_id"),
		requesterExternalSessionKey: text("requester_external_session_key"),
		approverType: text("approver_type").$type<"user" | "tedi">().notNull(),
		approverId: text("approver_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkApprovalProposals.$inferSelect)["status"]>
			>()
			.notNull()
			.default("pending"),
		rationale: text("rationale").notNull(),
		expiresAt: text("expires_at").notNull(),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		index("idx_work_approval_resolved").on(t.resolvedAt),
		index("idx_work_approval_approver_status").on(
			t.orgId,
			t.approverType,
			t.approverId,
			t.status,
		),
		index("idx_work_approval_item_created").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
		),
		foreignKey({
			name: "work_approval_proposals_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_approval_proposal_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		uniqueIndex("uniq_work_approval_pending_scope")
			.on(
				t.orgId,
				t.workItemId,
				t.workItemVersion,
				t.authorityKey,
				t.action,
				t.approverType,
				t.approverId,
			)
			.where(sql`(status = 'pending'::text)`),
	],
);
export const workAttemptInspections = pgTable(
	"work_attempt_inspections",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		machineName: text("machine_name"),
		repository: text("repository"),
		operation: text("operation")
			.$type<
				NonNullable<(typeof d1WorkAttemptInspections.$inferSelect)["operation"]>
			>()
			.notNull(),
		path: text("path"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1WorkAttemptInspections.$inferSelect)["status"]>
			>()
			.notNull()
			.default("requested"),
		resultJson:
			jsonb("result_json").$type<
				NonNullable<
					(typeof d1WorkAttemptInspections.$inferSelect)["resultJson"]
				>
			>(),
		clientRequestId: text("client_request_id").notNull(),
		createdAt: text("created_at").notNull(),
		claimedAt: text("claimed_at"),
		reportedAt: text("reported_at"),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_inspection_request").on(
			t.orgId,
			t.workItemId,
			t.clientRequestId,
		),
		index("idx_work_attempt_inspection_attempt_status").on(
			t.attemptId,
			t.status,
		),
		foreignKey({
			name: "work_attempt_inspections_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_inspection_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttemptMessages = pgTable(
	"work_attempt_messages",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkAttemptMessages.$inferSelect)["kind"]>>()
			.notNull(),
		body: text("body").notNull().default(""),
		senderType: text("sender_type")
			.$type<
				NonNullable<(typeof d1WorkAttemptMessages.$inferSelect)["senderType"]>
			>()
			.notNull(),
		senderId: text("sender_id").notNull(),
		interrupt: boolean("interrupt").notNull().default(false),
		createdAt: text("created_at").notNull(),
		deliveredAt: text("delivered_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		index("idx_work_attempt_messages_attempt_delivered").on(
			t.attemptId,
			t.deliveredAt,
		),
		index("idx_work_attempt_messages_item_sequence").on(
			t.orgId,
			t.workItemId,
			t.sequence,
		),
		foreignKey({
			name: "work_attempt_messages_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttemptOutcomes = pgTable(
	"work_attempt_outcomes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		admissionId: text("admission_id"),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		workKind: text("work_kind").$type<WorkItemKind>().notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		projectId: text("project_id"),
		size: text("size"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["tags"]>
		>(),
		workItemVersion: bigint("work_item_version", { mode: "number" }),
		executorType: text("executor_type")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["executorType"]>
			>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		tool: text("tool"),
		model: text("model"),
		effort: text("effort"),
		decider:
			text("decider").$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["decider"]>
			>(),
		tokensIn: bigint("tokens_in", { mode: "number" }),
		tokensOut: bigint("tokens_out", { mode: "number" }),
		costMicros: bigint("cost_micros", { mode: "number" }),
		estimatedCostUsd: doublePrecision("estimated_cost_usd"),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at").notNull(),
		wallTimeMs: bigint("wall_time_ms", { mode: "number" }),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["outcome"]>
			>()
			.notNull(),
		reworkedAt: text("reworked_at"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
		// Kept by the work_attempt_outcomes_costs trigger from the columns above, so
		// a report never unpacks each run's metadata. Never write them directly.
		reportedCostMicros: doublePrecision("reported_cost_micros"),
		observedCostMicros: doublePrecision("observed_cost_micros"),
		expectedCostUsd: numeric("expected_cost_usd", { mode: "number" }),
		costBasis: text("cost_basis"),
		providerKey: text("provider_key"),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_outcome_attempt").on(t.attemptId),
		index("idx_work_attempt_outcome_org_grouping").on(
			t.orgId,
			t.workKind,
			t.tool,
			t.model,
			t.effort,
		),
		index("idx_work_attempt_outcome_org_finished").on(t.orgId, t.finishedAt),
		index("idx_work_attempt_outcome_work_item").on(t.orgId, t.workItemId),
		index("idx_work_attempt_outcome_org_kind_finished").on(
			t.orgId,
			t.workKind,
			t.finishedAt,
		),
		foreignKey({
			name: "work_attempt_outcomes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_attempt_outcomes_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_outcome_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/**
 * One narrow row per settled Attempt with everything a routing outcome summary
 * reads. The Attempt, its outcome, its Work Item and their events are each
 * several KB apart, so 30 days of them took up to 90 s to visit.
 *
 * Triggers in the drizzle-pg migrations keep it current; never write it
 * directly. Attempts that finished before 21 Nov 2026 have no row.
 */
export const workAttemptRoutingFacts = pgTable(
	"work_attempt_routing_facts",
	{
		attemptId: text("attempt_id")
			.primaryKey()
			.references(() => workAttemptOutcomes.attemptId, { onDelete: "cascade" }),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		finishedAt: text("finished_at").notNull(),
		workKind: text("work_kind").$type<WorkItemKind>().notNull(),
		tool: text("tool"),
		model: text("model"),
		effort: text("effort"),
		providerKey: text("provider_key"),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1WorkAttemptOutcomes.$inferSelect)["outcome"]>
			>()
			.notNull(),
		reworkedAt: text("reworked_at"),
		/** When a person first sent the landing back or a Check first failed it. */
		refutedAt: text("refuted_at"),
		/** When a Check, review or approval first completed the landed Work. */
		confirmedAt: text("confirmed_at"),
		/** Who the failure belongs to; null for an outcome that is no failure. */
		failureAttribution: text("failure_attribution"),
		/** The Work Item is an independent Check of another one. */
		isCheck: boolean("is_check").notNull(),
		/** The person who owns the Work Item; null for team, tedi or system Work. */
		ownerUserId: text("owner_user_id"),
		difficulty: text("difficulty"),
		area: text("area"),
		size: text("size"),
		observedCostMicros: doublePrecision("observed_cost_micros"),
		tokensIn: bigint("tokens_in", { mode: "number" }),
		tokensOut: bigint("tokens_out", { mode: "number" }),
		wallTimeMs: bigint("wall_time_ms", { mode: "number" }),
	},
	(t) => [
		index("idx_work_attempt_routing_facts_org_finished").on(
			t.orgId,
			t.finishedAt,
		),
		index("idx_work_attempt_routing_facts_work_item").on(t.orgId, t.workItemId),
	],
);
export const workAttemptSteps = pgTable(
	"work_attempt_steps",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		seq: bigint("seq", { mode: "number" }).notNull(),
		at: bigint("at", { mode: "number" }).notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkAttemptSteps.$inferSelect)["kind"]>>()
			.notNull(),
		text: text("text").notNull(),
		choices:
			jsonb("choices").$type<
				NonNullable<(typeof d1WorkAttemptSteps.$inferSelect)["choices"]>
			>(),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_step_seq").on(t.attemptId, t.seq),
		index("idx_work_attempt_steps_item_attempt_seq").on(
			t.workItemId,
			t.attemptId,
			t.seq,
		),
		foreignKey({
			name: "work_attempt_steps_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workAttempts = pgTable(
	"work_attempts",
	{
		id: text("id").primaryKey(),
		admissionId: text("admission_id"),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		executorType: text("executor_type").$type<WorkExecutorType>().notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		runId: text("run_id"),
		runtimeState: text("runtime_state")
			.$type<WorkAttemptRuntimeState>()
			.notNull()
			.default("running"),
		outcome: text("outcome").$type<WorkAttemptOutcome>(),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		startedAt: text("started_at").notNull(),
		heartbeatAt: text("heartbeat_at").notNull(),
		expiresAt: text("expires_at"),
		finishedAt: text("finished_at"),
		summary: keptText("summary"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		metadata: keptJson("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_work_attempt_number").on(
			t.orgId,
			t.workItemId,
			t.attemptNumber,
		),
		uniqueIndex("uniq_work_attempt_admission").on(t.admissionId),
		index("idx_work_attempt_executor_state").on(
			t.orgId,
			t.executorType,
			t.executorId,
			t.runtimeState,
		),
		index("idx_work_attempt_expiry").on(t.runtimeState, t.expiresAt),
		index("idx_work_attempt_org_started").on(t.orgId, t.startedAt),
		index("idx_work_attempt_org_heartbeat").on(t.orgId, t.heartbeatAt),
		index("idx_work_attempt_org_item_heartbeat").on(
			t.orgId,
			t.workItemId,
			t.heartbeatAt,
		),
		index("idx_work_attempt_org_state_started").on(
			t.orgId,
			t.runtimeState,
			t.startedAt,
		),
		foreignKey({
			name: "work_attempts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_attempt_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_work_attempt_org_item_started").on(
			t.orgId,
			t.workItemId,
			t.startedAt.desc().nullsFirst(),
			t.id.desc().nullsFirst(),
		),
		uniqueIndex("uniq_work_attempt_active")
			.on(t.orgId, t.workItemId)
			.where(
				sql`(runtime_state = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'retrying'::text]))`,
			),
		check(
			"chk_work_attempt_identity",
			sql`(((executor_type = ANY (ARRAY['human'::text, 'tedi'::text])) AND (executor_session_id IS NULL) AND (external_session_key IS NULL)) OR ((executor_type = 'external_agent'::text) AND (executor_session_id IS NOT NULL) AND (external_session_key IS NOT NULL)))`,
		),
		check(
			"chk_work_attempt_terminal_state",
			sql`(((runtime_state = ANY (ARRAY['failed'::text, 'expired'::text, 'finished'::text, 'cancelled'::text])) AND (finished_at IS NOT NULL) AND (outcome IS NOT NULL)) OR ((runtime_state = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'retrying'::text])) AND (finished_at IS NULL) AND (outcome IS NULL)))`,
		),
	],
);
/**
 * The work_attempts.metadata fields the runner usage report and the agent
 * scorecard history read, at the same JSON paths. Attempt metadata runs to ~13 KB, stored out of line, so a report
 * over a month of Attempts read mostly TOAST. `outcome` keeps the same for the
 * Attempt's work_attempt_outcomes row. Triggers in the drizzle-pg migrations
 * keep both current; a missing value is read from the full row.
 */
export const workAttemptUsageFacts = pgTable("work_attempt_usage_facts", {
	attemptId: text("attempt_id")
		.primaryKey()
		.references(() => workAttempts.id, { onDelete: "cascade" }),
	facts: jsonb("facts").notNull(),
	outcome: jsonb("outcome"),
});
export const workBudgetEnvelopes = pgTable(
	"work_budget_envelopes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		scopeType: text("scope_type").$type<WorkBudgetScope>().notNull(),
		scopeId: text("scope_id").notNull(),
		limitMicros: bigint("limit_micros", { mode: "number" }).notNull(),
		reservationMicros: bigint("reservation_micros", {
			mode: "number",
		}).notNull(),
		currency: text("currency").notNull().default("USD"),
		mode: text("mode").$type<WorkBudgetMode>().notNull().default("stop"),
		automatic: boolean("automatic").notNull().default(false),
		alertedPercent: bigint("alerted_percent", { mode: "number" })
			.notNull()
			.default(0),
		enabled: boolean("enabled").notNull().default(true),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_budget_scope").on(t.orgId, t.scopeType, t.scopeId),
		uniqueIndex("uniq_work_budget_org_id").on(t.orgId, t.id),
		index("idx_work_budget_org_enabled").on(t.orgId, t.enabled),
		foreignKey({
			name: "work_budget_envelopes_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_work_budget_limit", sql`(limit_micros >= 0)`),
		check(
			"chk_work_budget_reservation",
			sql`((reservation_micros >= 0) AND (reservation_micros <= limit_micros))`,
		),
	],
);
export const workBudgetReservations = pgTable(
	"work_budget_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		envelopeId: text("envelope_id").notNull(),
		envelopeVersion: bigint("envelope_version", { mode: "number" }).notNull(),
		amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
		consumedMicros: bigint("consumed_micros", { mode: "number" }),
		state: text("state")
			.$type<
				NonNullable<(typeof d1WorkBudgetReservations.$inferSelect)["state"]>
			>()
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_budget_reservation_admission_envelope").on(
			t.admissionId,
			t.envelopeId,
		),
		index("idx_work_budget_reservation_envelope_active").on(
			t.orgId,
			t.envelopeId,
			t.state,
			t.expiresAt,
		),
		foreignKey({
			name: "fk_work_budget_reservation_admission",
			columns: [t.orgId, t.workItemId, t.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_budget_reservation_envelope",
			columns: [t.orgId, t.envelopeId],
			foreignColumns: [workBudgetEnvelopes.orgId, workBudgetEnvelopes.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_budget_reservation_amount", sql`(amount_micros >= 0)`),
	],
);
export const workCaseItems = pgTable(
	"work_case_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		caseId: text("case_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		rationale: text("rationale"),
		discoveredAt: text("discovered_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_work_case_item").on(t.orgId, t.caseId, t.workItemId),
		index("idx_work_case_items_work").on(t.orgId, t.workItemId),
		foreignKey({
			name: "fk_work_case_item_case",
			columns: [t.orgId, t.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_case_item_work",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workCases = pgTable(
	"work_cases",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		title: text("title").notNull(),
		description: text("description"),
		kind: text("kind").notNull(),
		stage: text("stage")
			.$type<NonNullable<(typeof d1WorkCases.$inferSelect)["stage"]>>()
			.notNull()
			.default("investigating"),
		accountableOwnerType: text("accountable_owner_type")
			.$type<
				NonNullable<(typeof d1WorkCases.$inferSelect)["accountableOwnerType"]>
			>()
			.notNull(),
		accountableOwnerId: text("accountable_owner_id").notNull(),
		openedAt: text("opened_at").notNull(),
		targetResolutionAt: text("target_resolution_at"),
		proofRef: text("proof_ref"),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkCases.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		closedAt: text("closed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_cases_org_id").on(t.orgId, t.id),
		index("idx_work_cases_org_stage").on(t.orgId, t.stage, t.createdAt),
		index("idx_work_cases_project").on(t.orgId, t.projectId),
		foreignKey({
			name: "work_cases_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_case_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_case_owner", sql`(length(accountable_owner_id) > 0)`),
	],
);
export const workEvents = pgTable(
	"work_events",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		id: text("id").notNull().unique(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		attemptId: text("attempt_id"),
		eventType: text("event_type").notNull(),
		actorType: text("actor_type")
			.$type<NonNullable<(typeof d1WorkEvents.$inferSelect)["actorType"]>>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		payload: jsonb("payload")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		occurredAt: text("occurred_at").notNull(),
	},
	(t) => [
		index("idx_work_events_occurred").on(t.occurredAt),
		index("idx_work_events_org_occurred").on(t.orgId, t.occurredAt, t.id),
		index("idx_work_events_project_occurred").on(
			t.orgId,
			t.projectId,
			t.occurredAt,
			t.id,
		),
		index("idx_work_events_objective_occurred").on(
			t.orgId,
			t.objectiveId,
			t.occurredAt,
			t.id,
		),
		index("idx_work_events_project_sequence").on(
			t.orgId,
			t.projectId,
			t.sequence,
		),
		index("idx_work_events_objective_sequence").on(
			t.orgId,
			t.objectiveId,
			t.sequence,
		),
		index("idx_work_events_item_sequence").on(
			t.orgId,
			t.workItemId,
			t.sequence,
		),
		index("idx_work_events_attempt_sequence").on(t.attemptId, t.sequence),
		index("idx_work_events_org_type_actor").on(
			t.orgId,
			t.eventType,
			t.actorType,
		),
		index("idx_work_events_org_type_occurred").on(
			t.orgId,
			t.eventType,
			t.occurredAt,
		),
		index("idx_work_events_item_type_occurred").on(
			t.orgId,
			t.workItemId,
			t.eventType,
			t.occurredAt,
		),
		index("idx_work_events_held_digest_due")
			.on(
				sql`(${t.payload} #>> '{proposalVerdict,digestAfter}'::text[])`,
				t.workItemId,
			)
			.where(sql`${t.eventType} = 'work.proposal_held'`),
		index("idx_work_events_item_lane_grant")
			.on(t.orgId, t.workItemId)
			.where(sql`${t.eventType} = 'lane.attempt_granted'`),
		foreignKey({
			name: "work_events_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_events_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_event_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workEvidence = pgTable(
	"work_evidence",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		attemptId: text("attempt_id"),
		claimKey: text("claim_key").notNull(),
		kind: text("kind").notNull(),
		uri: text("uri").notNull(),
		digest: text("digest"),
		mediaType: text("media_type"),
		label: text("label"),
		submittedByType: text("submitted_by_type")
			.$type<
				NonNullable<(typeof d1WorkEvidence.$inferSelect)["submittedByType"]>
			>()
			.notNull(),
		submittedById: text("submitted_by_id").notNull(),
		submittedBySessionId: text("submitted_by_session_id"),
		disposition: text("disposition")
			.$type<NonNullable<(typeof d1WorkEvidence.$inferSelect)["disposition"]>>()
			.notNull()
			.default("pending"),
		reviewedByType:
			text("reviewed_by_type").$type<
				NonNullable<(typeof d1WorkEvidence.$inferSelect)["reviewedByType"]>
			>(),
		reviewedById: text("reviewed_by_id"),
		reviewedBySessionId: text("reviewed_by_session_id"),
		reviewReason: text("review_reason"),
		submittedAt: text("submitted_at").notNull(),
		reviewedAt: text("reviewed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkEvidence.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
	},
	(t) => [
		index("idx_work_evidence_item_disposition").on(
			t.orgId,
			t.workItemId,
			t.disposition,
		),
		index("idx_work_evidence_attempt").on(t.attemptId),
		index("idx_work_evidence_uri").on(t.uri),
		foreignKey({
			name: "work_evidence_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_evidence_attempt_id_work_attempts_id_fk",
			columns: [t.attemptId],
			foreignColumns: [workAttempts.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_evidence_item_org",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemComments = pgTable(
	"work_item_comments",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id").notNull(),
		authorType: text("author_type")
			.$type<
				NonNullable<(typeof d1WorkItemComments.$inferSelect)["authorType"]>
			>()
			.notNull(),
		authorId: text("author_id"),
		body: text("body").notNull(),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkItemComments.$inferSelect)["metadata"]>
			>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_item_comments_work_item").on(t.workItemId),
		index("idx_work_item_comments_find_body").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, regexp_replace(body, '[^[:alnum:]]+'::text, ' '::text, 'g'::text))`,
		),
		index("idx_work_item_comments_org").on(t.orgId),
		index("idx_work_item_comments_page").on(
			t.orgId,
			t.workItemId,
			t.createdAt,
			t.id,
		),
		foreignKey({
			name: "work_item_comments_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_comments_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workCommentMentions = pgTable(
	"work_comment_mentions",
	{
		commentId: text("comment_id")
			.notNull()
			.references(() => workItemComments.id, { onDelete: "cascade" }),
		orgId: text("org_id").notNull(),
		userId: text("user_id").notNull(),
		createdAt: text("created_at").notNull(),
		readAt: text("read_at"),
	},
	(t) => [
		primaryKey({ columns: [t.commentId, t.userId] }),
		index("idx_work_comment_mentions_unread")
			.on(t.orgId, t.userId, t.createdAt.desc(), t.commentId.desc())
			.where(sql`${t.readAt} is null`),
	],
);

export const workItemOrgCounts = pgTable(
	"work_item_org_counts",
	{
		orgId: text("org_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "work_item_org_counts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemRelations = pgTable(
	"work_item_relations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		fromWorkItemId: text("from_work_item_id").notNull(),
		toWorkItemId: text("to_work_item_id").notNull(),
		relationType: text("relation_type")
			.$type<
				NonNullable<(typeof d1WorkItemRelations.$inferSelect)["relationType"]>
			>()
			.notNull(),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkItemRelations.$inferSelect)["metadata"]>
			>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_item_relations_org").on(t.orgId),
		index("idx_work_item_relations_to").on(t.toWorkItemId),
		uniqueIndex("uniq_work_item_relation").on(
			t.fromWorkItemId,
			t.toWorkItemId,
			t.relationType,
		),
		foreignKey({
			name: "work_item_relations_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_relations_from_work_item_id_work_items_id_fk",
			columns: [t.fromWorkItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_relations_to_work_item_id_work_items_id_fk",
			columns: [t.toWorkItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItemSources = pgTable(
	"work_item_sources",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id"),
		workItemId: text("work_item_id"),
		provider: text("provider").notNull(),
		externalId: text("external_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["kind"]>>()
			.notNull()
			.default("other"),
		externalUrl: text("external_url"),
		title: text("title"),
		contentHash: text("content_hash"),
		state: text("state")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["state"]>>()
			.notNull()
			.default("current"),
		lastCheckedAt: text("last_checked_at"),
		lastChangedAt: text("last_changed_at"),
		missingSinceAt: text("missing_since_at"),
		tombstonedAt: text("tombstoned_at"),
		attributedTo: text("attributed_to"),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1WorkItemSources.$inferSelect)["metadata"]>>()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
	},
	(t) => [
		uniqueIndex("uniq_work_item_source_owner_external_both")
			.on(t.orgId, t.provider, t.externalId, t.projectId, t.workItemId)
			.where(sql`${t.projectId} IS NOT NULL AND ${t.workItemId} IS NOT NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_project")
			.on(t.orgId, t.provider, t.externalId, t.projectId)
			.where(sql`${t.projectId} IS NOT NULL AND ${t.workItemId} IS NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_work_item")
			.on(t.orgId, t.provider, t.externalId, t.workItemId)
			.where(sql`${t.projectId} IS NULL AND ${t.workItemId} IS NOT NULL`),
		uniqueIndex("uniq_work_item_source_owner_external_orphan")
			.on(t.orgId, t.provider, t.externalId)
			.where(sql`${t.projectId} IS NULL AND ${t.workItemId} IS NULL`),
		index("idx_work_item_source_project").on(t.orgId, t.projectId, t.state),
		index("idx_work_item_source_work_item").on(t.orgId, t.workItemId),
		index("idx_work_item_source_sweep").on(
			t.orgId,
			t.provider,
			t.lastCheckedAt,
		),
		foreignKey({
			name: "work_item_sources_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_item_sources_project_id_projects_id_fk",
			columns: [t.projectId],
			foreignColumns: [projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workItems = pgTable(
	"work_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		title: taskText("title").notNull(),
		description: taskText("description"),
		disposition: text("disposition")
			.$type<WorkItemDisposition>()
			.notNull()
			.default("proposed"),
		workKind: text("work_kind")
			.$type<WorkItemKind>()
			.notNull()
			.default("other"),
		riskLevel: text("risk_level")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["riskLevel"]>>()
			.notNull()
			.default("medium"),
		reviewPolicy: text("review_policy")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["reviewPolicy"]>>()
			.notNull()
			.default("check"),
		handedInAt: text("handed_in_at"),
		handedInAttemptId: text("handed_in_attempt_id"),
		reviewDueAt: text("review_due_at"),
		reviewWorkItemId: text("review_work_item_id"),
		reviewOfWorkItemId: text("review_of_work_item_id"),
		reviewRound: bigint("review_round", { mode: "number" })
			.notNull()
			.default(0),
		acceptanceContract: taskContract("acceptance_contract"),
		requiredCapabilities: jsonb("required_capabilities")
			.$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["requiredCapabilities"]>
			>()
			.notNull()
			.default([]),
		requiredAuthorities: jsonb("required_authorities")
			.$type<string[]>()
			.notNull()
			.default([]),
		admissionSpecRevision: text("admission_spec_revision").notNull(),
		resourceReadGrants: jsonb("resource_read_grants").$type<
			NonNullable<(typeof d1WorkItems.$inferSelect)["resourceReadGrants"]>
		>(),
		legacyPriority: text("priority").notNull().default("medium"),
		priority: text("priority_level", {
			enum: ["low", "normal", "high", "urgent"],
		})
			.notNull()
			.default("normal"),
		accountableOwnerType: text("accountable_owner_type").$type<
			NonNullable<(typeof d1WorkItems.$inferSelect)["accountableOwnerType"]>
		>(),
		accountableOwnerId: text("accountable_owner_id"),
		stewardType:
			text("steward_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["stewardType"]>
			>(),
		stewardId: text("steward_id"),
		reviewerType:
			text("reviewer_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["reviewerType"]>
			>(),
		reviewerId: text("reviewer_id"),
		reviewerLeaseExpiresAt: text("reviewer_lease_expires_at"),
		objectiveId: text("objective_id"),
		workClass: text("work_class").$type<WorkItemClass>(),
		purposeExceptionExpiresAt: text("purpose_exception_expires_at"),
		projectId: text("project_id"),
		parentWorkItemId: text("parent_work_item_id"),
		executorType:
			text("executor_type").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["executorType"]>
			>(),
		executorId: text("executor_id"),
		dispatchState:
			text("dispatch_state").$type<
				NonNullable<(typeof d1WorkItems.$inferSelect)["dispatchState"]>
			>(),
		delegationDepth: bigint("delegation_depth", { mode: "number" }),
		maxAttempts: bigint("max_attempts", { mode: "number" }),
		rootWorkItemId: text("root_work_item_id"),
		rootGoal: taskText("root_goal"),
		budgetShareMicros: bigint("budget_share_micros", { mode: "number" }),
		sourceSessionKey: text("source_session_key"),
		sourceIntentId: text("source_intent_id"),
		workspaceId: text("workspace_id"),
		dueDate: text("due_date"),
		deadline: text("deadline"),
		startAt: text("start_at"),
		durationDays: bigint("duration_days", { mode: "number" }),
		provenance: jsonb("provenance")
			.$type<NonNullable<(typeof d1WorkItems.$inferSelect)["provenance"]>>()
			.default({}),
		repositoryObserver: bigint("repository_observer", { mode: "number" }),
		report: taskText("report"),
		observerWokenAt: text("observer_woken_at"),
		metadataSource: text("metadata_source"),
		delegationRootId: text("delegation_root_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>().default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		acceptedAt: text("accepted_at"),
		completedAt: text("completed_at"),
		archivedAt: text("archived_at"),
		cancelledAt: text("cancelled_at"),
		landedAt: text("landed_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		check(
			"work_items_valid_admission_revision",
			sql`${t.admissionSpecRevision} !~* '^[[:space:]]*(legacy)?[[:space:]]*$'`,
		),
		uniqueIndex("uniq_work_items_org_id").on(t.orgId, t.id),
		index("idx_work_items_metadata_source").on(
			t.orgId,
			t.metadataSource,
			t.createdAt,
		),
		index("idx_work_items_observer_report_woken").on(
			t.orgId,
			t.projectId,
			t.repositoryObserver,
			sql`(${t.report} IS NULL)`,
			t.observerWokenAt,
		),
		index("idx_work_items_deadline").on(t.deadline),
		index("idx_work_items_due_date").on(t.dueDate),
		index("idx_work_items_repeating")
			.on(t.orgId, t.disposition, t.completedAt)
			.where(sql`jsonb_typeof(${t.metadata} -> 'repeats') = 'object'`),
		index("idx_work_items_repeat_series")
			.on(t.orgId, sql`(${t.metadata} ->> 'repeatSeries')`)
			.where(sql`(${t.metadata} ->> 'repeatSeries') IS NOT NULL`),
		index("idx_work_items_org_created").on(t.orgId, t.createdAt),
		index("idx_work_items_lane_executor").on(
			t.orgId,
			t.disposition,
			t.executorType,
			t.executorId,
			t.createdAt,
			t.id,
		),
		index("idx_work_items_org_kind_risk").on(t.orgId, t.workKind, t.riskLevel),
		index("idx_work_items_project").on(t.projectId),
		index("idx_work_items_org_project_created").on(
			t.orgId,
			t.projectId,
			t.createdAt,
		),
		index("idx_work_items_org_project_disposition").on(
			t.orgId,
			t.projectId,
			t.disposition,
		),
		index("idx_work_items_parent").on(t.parentWorkItemId),
		index("idx_work_items_delegation_root")
			.on(t.orgId, t.delegationRootId)
			.where(sql`${t.delegationRootId} IS NOT NULL`),
		index("idx_work_items_accountable_owner").on(
			t.orgId,
			t.accountableOwnerType,
			t.accountableOwnerId,
		),
		index("idx_work_items_objective").on(t.objectiveId),
		index("idx_work_items_org_objective").on(t.orgId, t.objectiveId),
		index("idx_work_items_org_class").on(t.orgId, t.workClass),
		index("idx_work_items_source_intent").on(t.sourceIntentId),
		index("idx_work_items_org_workspace")
			.on(t.orgId, t.workspaceId)
			.where(sql`${t.workspaceId} IS NOT NULL`),
		uniqueIndex("uniq_work_items_org_source_intent").on(
			t.orgId,
			t.sourceIntentId,
		),
		index("idx_work_items_task_import")
			.on(t.orgId, sql`(${t.provenance} ->> 'importId')`)
			.where(sql`(${t.provenance} ->> 'importId') IS NOT NULL`),
		index("idx_work_items_org_id_prefix").on(t.orgId, sql`${t.id} COLLATE "C"`),
		foreignKey({
			name: "work_items_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_items_objective_id_tedi_objectives_id_fk",
			columns: [t.objectiveId],
			foreignColumns: [tediObjectives.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "work_items_project_id_projects_id_fk",
			columns: [t.projectId],
			foreignColumns: [projects.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_work_items_continuity_objective").on(
			t.orgId,
			t.objectiveId,
			t.id,
		),
		index("idx_work_items_continuity_project").on(t.orgId, t.projectId, t.id),
		index("idx_work_items_find_description").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, regexp_replace(description, '[^[:alnum:]]+'::text, ' '::text, 'g'::text))`,
		),
		index("idx_work_items_find_title").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, regexp_replace(title, '[^[:alnum:]]+'::text, ' '::text, 'g'::text))`,
		),
		index("idx_work_items_title_trgm").using(
			"gin",
			sql`translate(${t.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops`,
		),
	],
);
export const workProjectHealthJudgments = pgTable(
	"work_project_health_judgments",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: WORK_HEALTH_STATUS_VALUES }).notNull(),
		summary: text("summary").notNull(),
		targetAt: text("target_at"),
		actorType: text("actor_type")
			.$type<
				NonNullable<
					(typeof d1WorkProjectHealthJudgments.$inferSelect)["actorType"]
				>
			>()
			.notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		actorExternalSessionKey: text("actor_external_session_key"),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<
					(typeof d1WorkProjectHealthJudgments.$inferSelect)["metadata"]
				>
			>()
			.notNull()
			.default({}),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		index("idx_work_project_health_observed").on(
			t.orgId,
			t.projectId,
			t.observedAt,
		),
		foreignKey({
			name: "work_project_health_judgments_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_project_health_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workResourcePools = pgTable(
	"work_resource_pools",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		resourceKey: text("resource_key").notNull(),
		allocationMode: text("allocation_mode")
			.$type<
				NonNullable<(typeof d1WorkResourcePools.$inferSelect)["allocationMode"]>
			>()
			.notNull(),
		capacity: bigint("capacity", { mode: "number" }).notNull(),
		ownerRef: text("owner_ref"),
		enabled: boolean("enabled").notNull().default(true),
		metadata: jsonb("metadata")
			.$type<
				NonNullable<(typeof d1WorkResourcePools.$inferSelect)["metadata"]>
			>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_resource_pool_key").on(t.orgId, t.resourceKey),
		uniqueIndex("uniq_work_resource_pool_org_id").on(t.orgId, t.id),
		foreignKey({
			name: "work_resource_pools_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_work_resource_pool_capacity", sql`(capacity > 0)`),
		check(
			"chk_work_resource_pool_mode",
			sql`((allocation_mode <> 'exclusive'::text) OR (capacity = 1))`,
		),
	],
);
export const workResourceRequirements = pgTable(
	"work_resource_requirements",
	{
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull().default(1),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.workItemId, t.resourceKey] }),
		foreignKey({
			name: "fk_work_resource_requirement_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_resource_requirement_pool",
			columns: [t.orgId, t.resourceKey],
			foreignColumns: [workResourcePools.orgId, workResourcePools.resourceKey],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_resource_requirement_quantity", sql`(quantity > 0)`),
	],
);
export const workResourceReservations = pgTable(
	"work_resource_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		poolId: text("pool_id").notNull(),
		poolVersion: bigint("pool_version", { mode: "number" }).notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		state: text("state")
			.$type<
				NonNullable<(typeof d1WorkResourceReservations.$inferSelect)["state"]>
			>()
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		uniqueIndex("uniq_work_resource_reservation_admission_key").on(
			t.admissionId,
			t.resourceKey,
		),
		index("idx_work_resource_reservation_pool_active").on(
			t.orgId,
			t.poolId,
			t.state,
			t.expiresAt,
		),
		foreignKey({
			name: "fk_work_resource_reservation_admission",
			columns: [t.orgId, t.workItemId, t.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_resource_reservation_pool",
			columns: [t.orgId, t.poolId],
			foreignColumns: [workResourcePools.orgId, workResourcePools.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check("chk_work_resource_reservation_quantity", sql`(quantity > 0)`),
	],
);
export const gitCommitAliases = pgTable(
	"git_commit_aliases",
	{
		oldSha: text("old_sha").primaryKey(),
		newSha: text("new_sha").notNull().unique(),
		repository: text("repository").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [],
);
export const workDue = pgTable(
	"work_due",
	{
		orgId: text("org_id").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkDue.$inferSelect)["kind"]>>()
			.notNull(),
		objectId: text("object_id").notNull(),
		dueAt: text("due_at").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkDue.$inferSelect)["status"]>>()
			.notNull()
			.default("pending"),
		leaseUntil: text("lease_until").notNull().default(""),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.kind, t.objectId] }),
		index("idx_work_due_status_due").on(t.status, t.dueAt),
	],
);
// A release transition and its rollback fence must compare the same locked row.
export const shipLockState = pgTable(
	"ship_lock_state",
	{
		singleton: boolean("singleton").primaryKey().default(true),
		active: boolean("active").notNull().default(false),
		everGranted: boolean("ever_granted").notNull().default(false),
		holders: jsonb("holders").notNull().default({}),
	},
	(t) => [
		check("ship_lock_singleton", sql`${t.singleton}`),
		check("ship_lock_rollback_fence", sql`${t.active} OR NOT ${t.everGranted}`),
		check(
			"ship_lock_holders",
			sql`jsonb_typeof(${t.holders}) = 'object' AND (${t.everGranted} OR ${t.holders} = '{}'::jsonb)`,
		),
	],
);
