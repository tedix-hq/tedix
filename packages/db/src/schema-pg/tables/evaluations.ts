/** Evaluations, learning and earned delegation. */
import type {
	competencyObservationAttestations as d1CompetencyObservationAttestations,
	competencyObservations as d1CompetencyObservations,
} from "../../schema/competency-observations";
import type { delegationValueClaims as d1DelegationValueClaims } from "../../schema/delegation-value-claims";
import type {
	tediEntrustmentGrants as d1TediEntrustmentGrants,
	tediOwnerPermissions as d1TediOwnerPermissions,
} from "../../schema/earned-delegation-entrustments";
import type { promotionDecisions as d1PromotionDecisions } from "../../schema/earned-delegation-promotions";
import type { entrustableActivities as d1EntrustableActivities } from "../../schema/earned-delegation-roles";
import type {
	harnessEvalResults as d1HarnessEvalResults,
	harnessEvalRuns as d1HarnessEvalRuns,
	harnessSubjectEvalResults as d1HarnessSubjectEvalResults,
	harnessSubjectEvalRuns as d1HarnessSubjectEvalRuns,
} from "../../schema/harness-evaluations";
import type {
	harnessSubjectTraceBundles as d1HarnessSubjectTraceBundles,
	traceBundles as d1TraceBundles,
} from "../../schema/harness-trace-bundles";
import type {
	harnessSubjectVersions as d1HarnessSubjectVersions,
	harnessVersions as d1HarnessVersions,
} from "../../schema/harness-versions";
import type {
	tenantBehavioralEvalAssertionResults as d1TenantBehavioralEvalAssertionResults,
	tenantBehavioralEvalCaseAttempts as d1TenantBehavioralEvalCaseAttempts,
	tenantBehavioralEvalCaseRuns as d1TenantBehavioralEvalCaseRuns,
	tenantBehavioralEvalRuns as d1TenantBehavioralEvalRuns,
} from "../../schema/tenant-behavioral-evals";
import { organizations } from "./access";
import { roleTemplates } from "./organizations";
import { tediRoleAssignments, tedis } from "./tedis";
import { workItems } from "./work";
import { keptJson } from "../work-text";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	LEARNING_CHANGE_KINDS,
	LEARNING_IMPROVEMENT_STATUSES,
	LEARNING_INTERACTION_KINDS,
	LEARNING_MEASUREMENT_WINDOWS,
	LEARNING_PROMOTION_ROUTES,
	LEARNING_SCOPE_KINDS,
	LEARNING_SIGNAL_CLASSES,
	LEARNING_SUBJECT_KINDS,
} from "@tedix/api-contract/schemas/learning-feedback";
import type { TenantBehavioralEvalRevisionSpec } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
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
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const competencyObservationAttestations = pgTable(
	"competency_observation_attestations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		observationId: text("observation_id").notNull(),
		principalType: text("principal_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservationAttestations.$inferSelect)["principalType"]
				>
			>()
			.notNull(),
		principalId: text("principal_id").notNull(),
		verdict: text("verdict")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservationAttestations.$inferSelect)["verdict"]
				>
			>()
			.notNull(),
		verificationMethod: text("verification_method").notNull(),
		independenceVerified: boolean("independence_verified").notNull(),
		authenticatedAt: text("authenticated_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_competency_attestation_principal").on(
			t.observationId,
			t.principalType,
			t.principalId,
		),
		index("idx_competency_attestation_org_principal").on(
			t.organizationId,
			t.principalType,
			t.principalId,
		),
		foreignKey({
			name: "competency_observation_attestations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observation_attestations_observation_id_competency_o",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const competencyObservations = pgTable(
	"competency_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		executorType: text("executor_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["executorType"]
				>
			>()
			.notNull(),
		executorId: text("executor_id").notNull(),
		activityId: text("activity_id").notNull(),
		clientObservationId: text("client_observation_id").notNull(),
		inputHash: text("input_hash").notNull(),
		executionOpportunityId: text("execution_opportunity_id").notNull(),
		workItemId: text("work_item_id"),
		sourceKind: text("source_kind").notNull(),
		sourceId: text("source_id").notNull(),
		traceBundleId: text("trace_bundle_id"),
		rationaleId: text("rationale_id"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		environment: text("environment").notNull(),
		rubricVersion: bigint("rubric_version", { mode: "number" }).notNull(),
		harness: text("harness").notNull(),
		harnessVersion: text("harness_version").notNull(),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["outcome"]>
			>()
			.notNull(),
		complexity: doublePrecision("complexity").notNull(),
		nonTrivial: boolean("non_trivial").notNull(),
		heldOut: boolean("held_out").notNull(),
		calibrationScore: doublePrecision("calibration_score").notNull(),
		escalationQuality: doublePrecision("escalation_quality").notNull(),
		learningTransfer: boolean("learning_transfer").notNull(),
		evidenceRefs: jsonb("evidence_refs")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["evidenceRefs"]
				>
			>()
			.notNull(),
		eligibilityStatus: text("eligibility_status")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["eligibilityStatus"]
				>
			>()
			.notNull()
			.default("pending"),
		evaluatorType: text("evaluator_type")
			.$type<
				NonNullable<
					(typeof d1CompetencyObservations.$inferSelect)["evaluatorType"]
				>
			>()
			.notNull(),
		evaluatorId: text("evaluator_id").notNull(),
		classificationMethod: text("classification_method").notNull(),
		evaluationRunId: text("evaluation_run_id"),
		proofVerifiedAt: text("proof_verified_at"),
		costMinorUnits: bigint("cost_minor_units", { mode: "number" }),
		costCurrency: text("cost_currency"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		ownerReviewMinutes: doublePrecision("owner_review_minutes"),
		policyViolationSeverity: bigint("policy_violation_severity", {
			mode: "number",
		})
			.notNull()
			.default(0),
		confidence: doublePrecision("confidence").notNull(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1CompetencyObservations.$inferSelect)["metadata"]>
			>(),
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
		uniqueIndex("uniq_competency_observation_org_client").on(
			t.organizationId,
			t.clientObservationId,
		),
		uniqueIndex("uniq_competency_observation_episode_activity").on(
			t.organizationId,
			t.tediId,
			t.executionOpportunityId,
			t.activityId,
			t.rubricVersion,
			t.harnessVersion,
		),
		index("idx_competency_observation_subject").on(
			t.tediId,
			t.activityId,
			t.occurredAt,
		),
		foreignKey({
			name: "competency_observations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_activity_id_entrustable_activities_id_f",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "competency_observations_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const delegationValueClaims = pgTable(
	"delegation_value_claims",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		observationId: text("observation_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		evaluationRunId: text("evaluation_run_id").notNull(),
		executorType: text("executor_type")
			.$type<
				NonNullable<
					(typeof d1DelegationValueClaims.$inferSelect)["executorType"]
				>
			>()
			.notNull()
			.default("tedi"),
		executorId: text("executor_id").notNull(),
		valueEventId: text("value_event_id").notNull(),
		valueEvidenceRef: text("value_evidence_ref").notNull(),
		valueMinorUnits: bigint("value_minor_units", { mode: "number" }).notNull(),
		currency: text("currency").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_delegation_value_claim_observation").on(
			t.organizationId,
			t.observationId,
		),
		uniqueIndex("uniq_delegation_value_claim_event").on(
			t.organizationId,
			t.valueEventId,
		),
		uniqueIndex("uniq_delegation_value_claim_evidence").on(
			t.organizationId,
			t.valueEvidenceRef,
		),
		index("idx_delegation_value_claim_tedi").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		foreignKey({
			name: "delegation_value_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_observation_id_competency_observations_",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "delegation_value_claims_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const earnedDelegationEvidenceRevisions = pgTable(
	"earned_delegation_evidence_revisions",
	{
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.tediId] }),
		foreignKey({
			name: "earned_delegation_evidence_revisions_organization_id_organizati",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "earned_delegation_evidence_revisions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const entrustableActivities = pgTable(
	"entrustable_activities",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id"),
		key: text("key").notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesId: text("supersedes_id"),
		roleTemplateId: text("role_template_id"),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["riskLevel"]>
			>()
			.notNull(),
		maximumLevel: text("maximum_level")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["maximumLevel"]
				>
			>()
			.notNull(),
		actionPatterns: jsonb("action_patterns")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["actionPatterns"]
				>
			>()
			.notNull(),
		toolIds: jsonb("tool_ids")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["toolIds"]>
			>()
			.notNull(),
		rubric: jsonb("rubric")
			.$type<
				NonNullable<(typeof d1EntrustableActivities.$inferSelect)["rubric"]>
			>()
			.notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicy: jsonb("evidence_policy")
			.$type<
				NonNullable<
					(typeof d1EntrustableActivities.$inferSelect)["evidencePolicy"]
				>
			>()
			.notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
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
		index("idx_entrustable_activity_risk").on(t.riskLevel),
		foreignKey({
			name: "entrustable_activities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "entrustable_activities_supersedes_id_entrustable_activities_id_",
			columns: [t.supersedesId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "entrustable_activities_role_template_id_role_templates_id_fk",
			columns: [t.roleTemplateId],
			foreignColumns: [roleTemplates.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const harnessEvalResults = pgTable(
	"harness_eval_results",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		score: doublePrecision("score").notNull(),
		gates: jsonb("gates")
			.$type<NonNullable<(typeof d1HarnessEvalResults.$inferSelect)["gates"]>>()
			.notNull()
			.default({}),
		passed: boolean("passed").notNull().default(false),
		lane: text("lane"),
		taskSetId: text("task_set_id"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessEvalResults.$inferSelect)["metadata"]>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_eval_results_version").on(t.harnessVersionId),
		index("idx_harness_eval_results_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_eval_results_org").on(t.orgId),
		index("idx_harness_eval_results_created").on(t.createdAt),
		foreignKey({
			name: "harness_eval_results_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_eval_results_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessEvalRuns = pgTable(
	"harness_eval_runs",
	{
		id: text("id").primaryKey(),
		harnessVersionId: text("harness_version_id").notNull(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
		passed: bigint("passed", { mode: "number" }).notNull().default(0),
		failed: bigint("failed", { mode: "number" }).notNull().default(0),
		meanScore: doublePrecision("mean_score").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		report:
			jsonb("report").$type<
				NonNullable<(typeof d1HarnessEvalRuns.$inferSelect)["report"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessEvalRuns.$inferSelect)["metadata"]>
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
		index("idx_harness_eval_runs_version").on(t.harnessVersionId),
		index("idx_harness_eval_runs_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_eval_runs_org").on(t.orgId),
		index("idx_harness_eval_runs_created").on(t.createdAt),
		foreignKey({
			name: "harness_eval_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_eval_runs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectEvalResults = pgTable(
	"harness_subject_eval_results",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalResults.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		harnessVersionId: text("harness_version_id").notNull(),
		score: doublePrecision("score").notNull(),
		gates: jsonb("gates")
			.$type<
				NonNullable<(typeof d1HarnessSubjectEvalResults.$inferSelect)["gates"]>
			>()
			.notNull()
			.default({}),
		passed: boolean("passed").notNull().default(false),
		lane: text("lane"),
		taskSetId: text("task_set_id"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalResults.$inferSelect)["metadata"]
				>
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
		index("idx_harness_subject_eval_results_subject").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_eval_results_org").on(t.orgId),
		index("idx_harness_subject_eval_results_version").on(t.harnessVersionId),
		index("idx_harness_subject_eval_results_created").on(t.createdAt),
		foreignKey({
			name: "harness_subject_eval_results_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectEvalRuns = pgTable(
	"harness_subject_eval_runs",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectEvalRuns.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		harnessVersionId: text("harness_version_id").notNull(),
		lane: text("lane").notNull(),
		taskSetId: text("task_set_id").notNull(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
		passed: bigint("passed", { mode: "number" }).notNull().default(0),
		failed: bigint("failed", { mode: "number" }).notNull().default(0),
		meanScore: doublePrecision("mean_score").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		report:
			jsonb("report").$type<
				NonNullable<(typeof d1HarnessSubjectEvalRuns.$inferSelect)["report"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessSubjectEvalRuns.$inferSelect)["metadata"]>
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
		index("idx_harness_subject_eval_runs_subject").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_eval_runs_org").on(t.orgId),
		index("idx_harness_subject_eval_runs_version").on(t.harnessVersionId),
		index("idx_harness_subject_eval_runs_created").on(t.createdAt),
		foreignKey({
			name: "harness_subject_eval_runs_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectTraceBundles = pgTable(
	"harness_subject_trace_bundles",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		harnessVersionId: text("harness_version_id").notNull(),
		eventIds: jsonb("event_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["eventIds"]
				>
			>()
			.notNull()
			.default([]),
		rationaleRecordIds: jsonb("rationale_record_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["rationaleRecordIds"]
				>
			>()
			.notNull()
			.default([]),
		artifactIds: jsonb("artifact_ids")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["artifactIds"]
				>
			>()
			.notNull()
			.default([]),
		evalResultId: text("eval_result_id"),
		bundleUri: text("bundle_uri"),
		summary: text("summary"),
		outcome:
			text("outcome").$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["outcome"]
				>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<
					(typeof d1HarnessSubjectTraceBundles.$inferSelect)["metadata"]
				>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_harness_subject_trace_bundles_subject_run").on(
			t.subjectKind,
			t.subjectId,
			t.runId,
		),
		index("idx_harness_subject_trace_bundles_subject_created").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_trace_bundles_version").on(t.harnessVersionId),
		index("idx_harness_subject_trace_bundles_org").on(t.orgId),
		index("idx_harness_subject_trace_bundles_tedi").on(t.tediId),
		foreignKey({
			name: "harness_subject_trace_bundles_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_subject_trace_bundles_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessSubjectVersions = pgTable(
	"harness_subject_versions",
	{
		id: text("id").primaryKey(),
		subjectKind: text("subject_kind")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["subjectKind"]
				>
			>()
			.notNull(),
		subjectId: text("subject_id").notNull(),
		tediId: text("tedi_id"),
		orgId: text("org_id"),
		version: text("version").notNull(),
		runtimeKind: text("runtime_kind"),
		components: jsonb("components")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["components"]
				>
			>()
			.notNull()
			.default({}),
		parentVersionId: text("parent_version_id"),
		reason: text("reason"),
		artifactCommitSha: text("artifact_commit_sha"),
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status")
			.$type<
				NonNullable<
					(typeof d1HarnessSubjectVersions.$inferSelect)["promotionStatus"]
				>
			>()
			.notNull()
			.default("proposed"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessSubjectVersions.$inferSelect)["metadata"]>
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
		index("idx_harness_subject_versions_subject_created").on(
			t.subjectKind,
			t.subjectId,
			t.createdAt,
		),
		index("idx_harness_subject_versions_subject_status").on(
			t.subjectKind,
			t.subjectId,
			t.promotionStatus,
		),
		index("idx_harness_subject_versions_org").on(t.orgId),
		index("idx_harness_subject_versions_tedi").on(t.tediId),
		foreignKey({
			name: "harness_subject_versions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_subject_versions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const harnessVersions = pgTable(
	"harness_versions",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		version: text("version").notNull(),
		runtimeKind: text("runtime_kind"),
		components: jsonb("components")
			.$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["components"]>
			>()
			.notNull()
			.default({}),
		parentVersionId: text("parent_version_id"),
		reason: text("reason"),
		artifactCommitSha: text("artifact_commit_sha"),
		traceSafetyPolicyId: text("trace_safety_policy_id"),
		promotionStatus: text("promotion_status")
			.$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["promotionStatus"]>
			>()
			.notNull()
			.default("proposed"),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1HarnessVersions.$inferSelect)["metadata"]>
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
		index("idx_harness_versions_tedi_created").on(t.tediId, t.createdAt),
		index("idx_harness_versions_tedi_status").on(t.tediId, t.promotionStatus),
		index("idx_harness_versions_org").on(t.orgId),
		foreignKey({
			name: "harness_versions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "harness_versions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const learningFeedbackAttributions = pgTable(
	"learning_feedback_attributions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientAttributionId: text("client_attribution_id").notNull(),
		feedbackEventId: text("feedback_event_id").notNull(),
		subjectKind: text("subject_kind", {
			enum: LEARNING_SUBJECT_KINDS,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		changeKind: text("change_kind", { enum: LEARNING_CHANGE_KINDS }).notNull(),
		rationale: text("rationale"),
		evidenceRefs: jsonb("evidence_refs").$type<string[]>().notNull(),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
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
		uniqueIndex("uniq_learning_attr_org_client_event").on(
			t.organizationId,
			t.clientAttributionId,
			t.feedbackEventId,
		),
		index("idx_learning_attr_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
		),
		index("idx_learning_attr_event").on(t.feedbackEventId),
		foreignKey({
			name: "learning_feedback_attributions_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_feedback_attributions_feedback_event_id_learning_inter",
			columns: [t.feedbackEventId],
			foreignColumns: [learningInteractionEvents.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const learningFeedbackMeasurements = pgTable(
	"learning_feedback_measurements",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientMeasurementId: text("client_measurement_id").notNull(),
		attributionId: text("attribution_id").notNull(),
		windowKind: text("window_kind", {
			enum: LEARNING_MEASUREMENT_WINDOWS,
		}).notNull(),
		windowStart: text("window_start").notNull(),
		windowEnd: text("window_end").notNull(),
		opportunityCount: bigint("opportunity_count", { mode: "number" }).notNull(),
		recurrenceCount: bigint("recurrence_count", { mode: "number" }).notNull(),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_learning_measure_org_client").on(
			t.organizationId,
			t.clientMeasurementId,
		),
		index("idx_learning_measure_attr_window").on(
			t.attributionId,
			t.windowKind,
			t.windowEnd,
		),
		foreignKey({
			name: "learning_feedback_measurements_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_feedback_measurements_attribution_id_learning_feedback",
			columns: [t.attributionId],
			foreignColumns: [learningFeedbackAttributions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const learningImprovementProposals = pgTable(
	"learning_improvement_proposals",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientProposalId: text("client_proposal_id").notNull(),
		tediId: text("tedi_id"),
		scopeKind: text("scope_kind", { enum: LEARNING_SCOPE_KINDS }).notNull(),
		scopeId: text("scope_id").notNull(),
		issueKey: text("issue_key").notNull(),
		subjectKind: text("subject_kind", {
			enum: LEARNING_SUBJECT_KINDS,
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		status: text("status", { enum: LEARNING_IMPROVEMENT_STATUSES })
			.notNull()
			.default("proposed"),
		promotionRoute: text("promotion_route", {
			enum: LEARNING_PROMOTION_ROUTES,
		}).notNull(),
		recommendation: text("recommendation").notNull(),
		evidenceEventIds: jsonb("evidence_event_ids").$type<string[]>().notNull(),
		attributionId: text("attribution_id"),
		baselineMeasurementId: text("baseline_measurement_id"),
		followupMeasurementId: text("followup_measurement_id"),
		evaluationNote: text("evaluation_note"),
		reviewReason: text("review_reason"),
		proposedByType: text("proposed_by_type", {
			enum: ["user", "tedi", "service", "api_key", "unknown"],
		}).notNull(),
		proposedById: text("proposed_by_id"),
		reviewedById: text("reviewed_by_id"),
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
		reviewedAt: text("reviewed_at"),
	},
	(t) => [
		uniqueIndex("uniq_learning_proposal_org_client").on(
			t.organizationId,
			t.clientProposalId,
		),
		index("idx_learning_proposal_org_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_learning_proposal_tedi_issue").on(t.tediId, t.issueKey),
		index("idx_learning_proposal_subject").on(
			t.organizationId,
			t.subjectKind,
			t.subjectId,
		),
		foreignKey({
			name: "learning_improvement_proposals_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_attribution_id_learning_feedback",
			columns: [t.attributionId],
			foreignColumns: [learningFeedbackAttributions.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_baseline_measurement_id_learning",
			columns: [t.baselineMeasurementId],
			foreignColumns: [learningFeedbackMeasurements.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_improvement_proposals_followup_measurement_id_learning",
			columns: [t.followupMeasurementId],
			foreignColumns: [learningFeedbackMeasurements.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const learningInteractionEvents = pgTable(
	"learning_interaction_events",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		actorType: text("actor_type", {
			enum: ["user", "tedi", "service", "api_key", "unknown"],
		}).notNull(),
		actorId: text("actor_id"),
		tediId: text("tedi_id"),
		clientEventId: text("client_event_id").notNull(),
		signalClass: text("signal_class", { enum: LEARNING_SIGNAL_CLASSES })
			.notNull()
			.default("quality"),
		eventKind: text("event_kind", {
			enum: LEARNING_INTERACTION_KINDS,
		}).notNull(),
		scopeKind: text("scope_kind", { enum: LEARNING_SCOPE_KINDS }).notNull(),
		scopeId: text("scope_id").notNull(),
		issueKey: text("issue_key"),
		surface: text("surface").notNull(),
		targetType: text("target_type"),
		targetId: text("target_id"),
		threadId: text("thread_id"),
		runId: text("run_id"),
		metadata: keptJson("metadata").$type<Record<string, JsonValue>>(),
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
		uniqueIndex("uniq_learning_event_org_client").on(
			t.organizationId,
			t.clientEventId,
		),
		index("idx_learning_event_org_occurred").on(t.organizationId, t.occurredAt),
		index("idx_learning_event_tedi_occurred").on(t.tediId, t.occurredAt),
		index("idx_learning_event_target_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.targetType,
			t.targetId,
			t.occurredAt,
		),
		index("idx_learning_event_issue").on(t.organizationId, t.issueKey),
		index("idx_learning_interaction_events_created").on(t.createdAt),
		index("idx_learning_event_surface_occurred").on(t.surface, t.occurredAt),
		index("idx_learning_event_surface_kind_occurred").on(
			t.organizationId,
			t.surface,
			t.eventKind,
			t.occurredAt,
		),
		index("idx_learning_event_scope_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.occurredAt,
		),
		index("idx_learning_event_scope_surface_occurred").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.surface,
			t.occurredAt,
		),
		foreignKey({
			name: "learning_interaction_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "learning_interaction_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_learning_event_corrections")
			.on(t.organizationId, t.scopeKind, t.scopeId, t.actorId)
			.where(sql`(event_kind = 'undone'::text)`),
		index("idx_learning_event_decision_choice").on(
			t.surface,
			sql`(metadata #>> '{decisionChoice}'::text[])`,
			t.scopeKind,
			t.occurredAt,
		),
		index("idx_learning_event_decision_history_personal")
			.on(t.organizationId, t.scopeId, t.occurredAt)
			.where(
				sql`((scope_kind = 'personal'::text) AND (surface = ANY (ARRAY['decision_capture'::text, 'agent_session_import'::text, 'activity_feed'::text, 'focus_feed'::text, 'decision_deck'::text, 'decision_deck_action'::text, 'work_outcome'::text, 'outbound_outcome'::text, 'work_fix'::text, 'decision_learning'::text, 'decision_edit_preference'::text, 'card_context'::text])) AND ((surface <> 'focus_feed'::text) OR (event_kind <> 'delivered'::text)))`,
			),
		index("idx_learning_event_decision_history_shared")
			.on(t.organizationId, t.occurredAt)
			.where(
				sql`((scope_kind <> 'personal'::text) AND (surface = ANY (ARRAY['decision_capture'::text, 'agent_session_import'::text, 'activity_feed'::text, 'focus_feed'::text, 'decision_deck'::text, 'decision_deck_action'::text, 'work_outcome'::text, 'outbound_outcome'::text, 'work_fix'::text, 'decision_learning'::text, 'decision_edit_preference'::text, 'card_context'::text])) AND ((surface <> 'focus_feed'::text) OR (event_kind <> 'delivered'::text)))`,
			),
		index("idx_learning_event_filing_owner_occurred").on(
			t.organizationId,
			sql`(metadata #>> '{ledgerOwnerId}'::text[])`,
			t.surface,
			t.occurredAt,
			t.id,
		),
		index("idx_learning_event_pending_filing")
			.on(t.organizationId, t.issueKey, t.occurredAt)
			.where(sql`((metadata #> '{pending}'::text[]) = 'true'::jsonb)`),
		index("idx_learning_event_shared_occurred")
			.on(t.organizationId, t.occurredAt)
			.where(sql`(scope_kind <> 'personal'::text)`),
	],
);
export const promotionDecisionObservations = pgTable(
	"promotion_decision_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		decisionId: text("decision_id").notNull(),
		observationId: text("observation_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_promotion_decision_observation").on(
			t.decisionId,
			t.observationId,
		),
		index("idx_promotion_decision_observation_org").on(t.organizationId),
		foreignKey({
			name: "promotion_decision_observations_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decision_observations_decision_id_promotion_decisions",
			columns: [t.decisionId],
			foreignColumns: [promotionDecisions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decision_observations_observation_id_competency_obser",
			columns: [t.observationId],
			foreignColumns: [competencyObservations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const promotionDecisions = pgTable(
	"promotion_decisions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		clientProposalId: text("client_proposal_id").notNull(),
		inputHash: text("input_hash").notNull(),
		tediId: text("tedi_id").notNull(),
		roleAssignmentId: text("role_assignment_id"),
		activityId: text("activity_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1PromotionDecisions.$inferSelect)["kind"]>>()
			.notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["status"]>
			>()
			.notNull()
			.default("proposed"),
		fromCareerStage:
			text("from_career_stage").$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["fromCareerStage"]
				>
			>(),
		toCareerStage:
			text("to_career_stage").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["toCareerStage"]>
			>(),
		fromEntrustmentLevel: text("from_entrustment_level").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["fromEntrustmentLevel"]
			>
		>(),
		fromEntrustmentStatus: text("from_entrustment_status").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["fromEntrustmentStatus"]
			>
		>(),
		toEntrustmentLevel: text("to_entrustment_level").$type<
			NonNullable<
				(typeof d1PromotionDecisions.$inferSelect)["toEntrustmentLevel"]
			>
		>(),
		targetRoleTemplateId: text("target_role_template_id"),
		targetRoleKey: text("target_role_key"),
		targetRoleName: text("target_role_name"),
		targetScope:
			jsonb("target_scope").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["targetScope"]>
			>(),
		targetExpiresAt: text("target_expires_at"),
		targetNextReviewAt: text("target_next_review_at"),
		expectedRoleRevision: bigint("expected_role_revision", { mode: "number" }),
		expectedEntrustmentRevision: bigint("expected_entrustment_revision", {
			mode: "number",
		}),
		evidenceObservationIds: jsonb("evidence_observation_ids")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["evidenceObservationIds"]
				>
			>()
			.notNull(),
		evidenceRefs: jsonb("evidence_refs")
			.$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["evidenceRefs"]>
			>()
			.notNull(),
		evidenceSnapshot: jsonb("evidence_snapshot")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["evidenceSnapshot"]
				>
			>()
			.notNull(),
		proposedByType: text("proposed_by_type")
			.$type<
				NonNullable<
					(typeof d1PromotionDecisions.$inferSelect)["proposedByType"]
				>
			>()
			.notNull(),
		proposedById: text("proposed_by_id").notNull(),
		decidedByType:
			text("decided_by_type").$type<
				NonNullable<(typeof d1PromotionDecisions.$inferSelect)["decidedByType"]>
			>(),
		decidedById: text("decided_by_id"),
		reason: text("reason"),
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
		proposalExpiresAt: text("proposal_expires_at").notNull(),
		decidedAt: text("decided_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		uniqueIndex("uniq_promotion_decision_org_client").on(
			t.organizationId,
			t.clientProposalId,
		),
		index("idx_promotion_decision_subject_status").on(
			t.tediId,
			t.status,
			t.createdAt,
		),
		index("idx_promotion_decision_org_kind").on(
			t.organizationId,
			t.kind,
			t.createdAt,
		),
		foreignKey({
			name: "promotion_decisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_role_assignment_id_tedi_role_assignments_id",
			columns: [t.roleAssignmentId],
			foreignColumns: [tediRoleAssignments.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "promotion_decisions_activity_id_entrustable_activities_id_fk",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tediEntrustmentGrants = pgTable(
	"tedi_entrustment_grants",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		roleAssignmentId: text("role_assignment_id"),
		activityId: text("activity_id").notNull(),
		level: text("level")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["level"]>
			>()
			.notNull()
			.default("observe"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		scope: jsonb("scope")
			.$type<
				NonNullable<(typeof d1TediEntrustmentGrants.$inferSelect)["scope"]>
			>()
			.notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		lastCertifiedAt: text("last_certified_at"),
		expiresAt: text("expires_at"),
		nextReviewAt: text("next_review_at").notNull(),
		restrictedAt: text("restricted_at"),
		reason: text("reason"),
		lastDecisionId: text("last_decision_id").notNull(),
		activityVersion: bigint("activity_version", { mode: "number" }).notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
		evidenceSnapshotHash: text("evidence_snapshot_hash").notNull(),
		grantedByType: text("granted_by_type")
			.$type<
				NonNullable<
					(typeof d1TediEntrustmentGrants.$inferSelect)["grantedByType"]
				>
			>()
			.notNull(),
		grantedById: text("granted_by_id").notNull(),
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
		uniqueIndex("uniq_tedi_entrustment_grant_activity").on(
			t.tediId,
			t.activityId,
		),
		index("idx_tedi_entrustment_grant_org_status").on(
			t.organizationId,
			t.status,
		),
		index("idx_tedi_entrustment_grant_expiry").on(t.status, t.expiresAt),
		foreignKey({
			name: "tedi_entrustment_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_role_assignment_id_tedi_role_assignment",
			columns: [t.roleAssignmentId],
			foreignColumns: [tediRoleAssignments.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_activity_id_entrustable_activities_id_f",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_entrustment_grants_last_decision_id_promotion_decisions_id",
			columns: [t.lastDecisionId],
			foreignColumns: [promotionDecisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tediOwnerPermissions = pgTable(
	"tedi_owner_permissions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		activityId: text("activity_id").notNull(),
		setting: text("setting")
			.$type<
				NonNullable<(typeof d1TediOwnerPermissions.$inferSelect)["setting"]>
			>()
			.notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		setByUserId: text("set_by_user_id").notNull(),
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
		uniqueIndex("uniq_tedi_owner_permission_activity").on(
			t.tediId,
			t.activityId,
		),
		index("idx_tedi_owner_permission_org").on(t.organizationId, t.tediId),
		foreignKey({
			name: "tedi_owner_permissions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_owner_permissions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_owner_permissions_activity_id_entrustable_activities_id_fk",
			columns: [t.activityId],
			foreignColumns: [entrustableActivities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_tedi_owner_permission_setting",
			sql`${t.setting} IN ('granted', 'removed')`,
		),
		check("chk_tedi_owner_permission_revision", sql`${t.revision} > 0`),
	],
);
export const tenantBehavioralEvalAssertionResults = pgTable(
	"tenant_behavioral_eval_assertion_results",
	{
		id: text("id").primaryKey(),
		caseRunId: text("case_run_id").notNull(),
		assertionIndex: bigint("assertion_index", { mode: "number" }).notNull(),
		type: text("type")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["type"]
				>
			>()
			.notNull(),
		passed: boolean("passed").notNull(),
		severity: text("severity")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["severity"]
				>
			>()
			.notNull()
			.default("gate"),
		disposition:
			text("disposition").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalAssertionResults.$inferSelect)["disposition"]
				>
			>(),
		detail: text("detail").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_assertion_result").on(t.caseRunId, t.assertionIndex),
		foreignKey({
			name: "tenant_behavioral_eval_assertion_results_case_run_id_tenant_beh",
			columns: [t.caseRunId],
			foreignColumns: [tenantBehavioralEvalCaseRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalCaseAttempts = pgTable(
	"tenant_behavioral_eval_case_attempts",
	{
		id: text("id").primaryKey(),
		caseRunId: text("case_run_id").notNull(),
		attemptNumber: bigint("attempt_number", { mode: "number" }).notNull(),
		homeRunId: text("home_run_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["status"]
				>
			>()
			.notNull(),
		disposition: text("disposition")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["disposition"]
				>
			>()
			.notNull(),
		error: text("error"),
		eventCursor: bigint("event_cursor", { mode: "number" }).notNull(),
		terminalStatus: text("terminal_status"),
		selectedRoute: text("selected_route"),
		effectsSuppressed: boolean("effects_suppressed"),
		executionReceipt:
			jsonb("execution_receipt").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseAttempts.$inferSelect)["executionReceipt"]
				>
			>(),
		recordedAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_case_attempt_number").on(t.caseRunId, t.attemptNumber),
		uniqueIndex("uq_tbe_case_attempt_home").on(t.homeRunId),
		foreignKey({
			name: "tenant_behavioral_eval_case_attempts_case_run_id_tenant_behavio",
			columns: [t.caseRunId],
			foreignColumns: [tenantBehavioralEvalCaseRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalCaseRuns = pgTable(
	"tenant_behavioral_eval_case_runs",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		caseId: text("case_id").notNull(),
		homeRunId: text("home_run_id").notNull(),
		attemptNumber: bigint("attempt_number", { mode: "number" })
			.notNull()
			.default(1),
		status: text("status")
			.$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["status"]
				>
			>()
			.notNull()
			.default("pending"),
		eventCursor: bigint("event_cursor", { mode: "number" })
			.notNull()
			.default(0),
		sawClosed: boolean("saw_closed").notNull().default(false),
		drained: boolean("drained").notNull().default(false),
		terminalStatus: text("terminal_status"),
		selectedRoute: text("selected_route"),
		effectsSuppressed: boolean("effects_suppressed"),
		error: text("error"),
		executionReceipt:
			jsonb("execution_receipt").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["executionReceipt"]
				>
			>(),
		disposition:
			text("disposition").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalCaseRuns.$inferSelect)["disposition"]
				>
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
		uniqueIndex("uq_tbe_case_run").on(t.runId, t.caseId),
		uniqueIndex("uq_tbe_home_run").on(t.homeRunId),
		foreignKey({
			name: "tenant_behavioral_eval_case_runs_run_id_tenant_behavioral_eval_",
			columns: [t.runId],
			foreignColumns: [tenantBehavioralEvalRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalDefinitions = pgTable(
	"tenant_behavioral_eval_definitions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		name: text("name").notNull(),
		latestRevision: bigint("latest_revision", { mode: "number" })
			.notNull()
			.default(1),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_definitions_id_org").on(t.id, t.organizationId),
		index("idx_tbe_definitions_org").on(t.organizationId, t.createdAt),
		foreignKey({
			name: "tenant_behavioral_eval_definitions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_definitions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalRevisions = pgTable(
	"tenant_behavioral_eval_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		definitionId: text("definition_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		spec: jsonb("spec").$type<TenantBehavioralEvalRevisionSpec>().notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_tbe_revisions_id_org").on(t.id, t.organizationId),
		uniqueIndex("uq_tbe_revision_number").on(t.definitionId, t.revision),
		index("idx_tbe_revisions_org_definition").on(
			t.organizationId,
			t.definitionId,
		),
		foreignKey({
			name: "tenant_behavioral_eval_revisions_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_revisions_definition_id_tenant_behaviora",
			columns: [t.definitionId],
			foreignColumns: [tenantBehavioralEvalDefinitions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_revision_definition_org",
			columns: [t.definitionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalDefinitions.id,
				tenantBehavioralEvalDefinitions.organizationId,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tenantBehavioralEvalRuns = pgTable(
	"tenant_behavioral_eval_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		definitionId: text("definition_id").notNull(),
		revisionId: text("revision_id").notNull(),
		tediId: text("tedi_id").notNull(),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TenantBehavioralEvalRuns.$inferSelect)["status"]>
			>()
			.notNull()
			.default("pending"),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		idempotencyKey: text("idempotency_key").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		manifest:
			jsonb("manifest").$type<
				NonNullable<
					(typeof d1TenantBehavioralEvalRuns.$inferSelect)["manifest"]
				>
			>(),
		manifestDigest: text("manifest_digest"),
		leaseToken: text("lease_token"),
		leaseUntil: text("lease_until"),
		passed: boolean("passed"),
		lastAdvanceError: text("last_advance_error"),
		lastAdvanceErrorPhase: text("last_advance_error_phase").$type<
			NonNullable<
				(typeof d1TenantBehavioralEvalRuns.$inferSelect)["lastAdvanceErrorPhase"]
			>
		>(),
		lastAdvanceErrorRetryable: boolean("last_advance_error_retryable"),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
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
		uniqueIndex("uq_tbe_run_idempotency").on(
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_tbe_runs_org").on(t.organizationId, t.createdAt),
		foreignKey({
			name: "tenant_behavioral_eval_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_definition_id_tenant_behavioral_eva",
			columns: [t.definitionId],
			foreignColumns: [tenantBehavioralEvalDefinitions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_revision_id_tenant_behavioral_eval_",
			columns: [t.revisionId],
			foreignColumns: [tenantBehavioralEvalRevisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "tenant_behavioral_eval_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_run_definition_org",
			columns: [t.definitionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalDefinitions.id,
				tenantBehavioralEvalDefinitions.organizationId,
			],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_tbe_run_revision_org",
			columns: [t.revisionId, t.organizationId],
			foreignColumns: [
				tenantBehavioralEvalRevisions.id,
				tenantBehavioralEvalRevisions.organizationId,
			],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const traceBundles = pgTable(
	"trace_bundles",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		orgId: text("org_id").notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id").notNull(),
		harnessVersionId: text("harness_version_id").notNull(),
		eventIds: jsonb("event_ids")
			.$type<NonNullable<(typeof d1TraceBundles.$inferSelect)["eventIds"]>>()
			.notNull()
			.default([]),
		rationaleRecordIds: jsonb("rationale_record_ids")
			.$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["rationaleRecordIds"]>
			>()
			.notNull()
			.default([]),
		artifactIds: jsonb("artifact_ids")
			.$type<NonNullable<(typeof d1TraceBundles.$inferSelect)["artifactIds"]>>()
			.notNull()
			.default([]),
		evalResultId: text("eval_result_id"),
		bundleUri: text("bundle_uri"),
		summary: text("summary"),
		outcome:
			text("outcome").$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["outcome"]>
			>(),
		metadata:
			jsonb("metadata").$type<
				NonNullable<(typeof d1TraceBundles.$inferSelect)["metadata"]>
			>(),
		archiveBodySha256: text("archive_body_sha256"),
		archiveBodyBytes: bigint("archive_body_bytes", { mode: "number" }),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_trace_bundles_tedi_run").on(t.tediId, t.runId),
		index("idx_trace_bundles_tedi_created").on(t.tediId, t.createdAt),
		index("idx_trace_bundles_org").on(t.orgId),
		index("idx_trace_bundles_created").on(t.createdAt),
		foreignKey({
			name: "trace_bundles_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "trace_bundles_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
