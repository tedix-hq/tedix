import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { COMPETENCY_OUTCOMES } from "@tedix/api-contract/schemas/earned-delegation";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { entrustableActivities } from "./earned-delegation-roles";
import { organizations } from "./organizations";
import { tedis } from "./tedis";
import { workItems } from "./work-items";

export const competencyObservations = sqliteTable(
	"competency_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		executorType: text("executor_type", {
			enum: ["tedi", "external_agent", "service"],
		}).notNull(),
		executorId: text("executor_id").notNull(),
		activityId: text("activity_id")
			.notNull()
			.references(() => entrustableActivities.id, { onDelete: "restrict" }),
		clientObservationId: text("client_observation_id").notNull(),
		inputHash: text("input_hash").notNull(),
		executionOpportunityId: text("execution_opportunity_id").notNull(),
		workItemId: text("work_item_id").references(() => workItems.id, {
			onDelete: "set null",
		}),
		sourceKind: text("source_kind").notNull(),
		sourceId: text("source_id").notNull(),
		traceBundleId: text("trace_bundle_id"),
		rationaleId: text("rationale_id"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level", {
			enum: ["low", "medium", "high", "critical"],
		}).notNull(),
		environment: text("environment").notNull(),
		rubricVersion: integer("rubric_version").notNull(),
		harness: text("harness").notNull(),
		harnessVersion: text("harness_version").notNull(),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		outcome: text("outcome", { enum: COMPETENCY_OUTCOMES }).notNull(),
		complexity: real("complexity").notNull(),
		nonTrivial: integer("non_trivial", { mode: "boolean" }).notNull(),
		heldOut: integer("held_out", { mode: "boolean" }).notNull(),
		calibrationScore: real("calibration_score").notNull(),
		escalationQuality: real("escalation_quality").notNull(),
		learningTransfer: integer("learning_transfer", {
			mode: "boolean",
		}).notNull(),
		evidenceRefs: text("evidence_refs", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		eligibilityStatus: text("eligibility_status", {
			enum: ["pending", "eligible", "ineligible"],
		})
			.notNull()
			.default("pending"),
		evaluatorType: text("evaluator_type", {
			enum: ["user", "api_key", "certification_service"],
		}).notNull(),
		evaluatorId: text("evaluator_id").notNull(),
		classificationMethod: text("classification_method").notNull(),
		evaluationRunId: text("evaluation_run_id"),
		proofVerifiedAt: text("proof_verified_at"),
		costMinorUnits: integer("cost_minor_units"),
		costCurrency: text("cost_currency"),
		durationMs: integer("duration_ms"),
		ownerReviewMinutes: real("owner_review_minutes"),
		policyViolationSeverity: integer("policy_violation_severity")
			.notNull()
			.default(0),
		confidence: real("confidence").notNull(),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_competency_observation_org_client").on(
			table.organizationId,
			table.clientObservationId,
		),
		uniqueIndex("uniq_competency_observation_episode_activity").on(
			table.organizationId,
			table.tediId,
			table.executionOpportunityId,
			table.activityId,
			table.rubricVersion,
			table.harnessVersion,
		),
		index("idx_competency_observation_subject").on(
			table.tediId,
			table.activityId,
			table.occurredAt,
		),
		check("chk_competency_observation_rubric", sql`${table.rubricVersion} > 0`),
		check(
			"chk_competency_observation_outcome",
			sql`${table.outcome} IN ('success', 'partial', 'failure', 'unverified')`,
		),
		check(
			"chk_competency_observation_executor",
			sql`${table.executorType} IN ('tedi', 'external_agent', 'service')`,
		),
		check(
			"chk_competency_observation_risk",
			sql`${table.riskLevel} IN ('low', 'medium', 'high', 'critical')`,
		),
		check(
			"chk_competency_observation_eligibility",
			sql`${table.eligibilityStatus} IN ('pending', 'eligible', 'ineligible')`,
		),
		check(
			"chk_competency_observation_scores",
			sql`${table.complexity} >= 0 AND ${table.complexity} <= 1 AND ${table.confidence} >= 0 AND ${table.confidence} <= 1 AND ${table.calibrationScore} >= 0 AND ${table.calibrationScore} <= 1 AND ${table.escalationQuality} >= 0 AND ${table.escalationQuality} <= 1`,
		),
		check(
			"chk_competency_observation_booleans",
			sql`${table.nonTrivial} IN (0, 1) AND ${table.heldOut} IN (0, 1) AND ${table.learningTransfer} IN (0, 1)`,
		),
		check(
			"chk_competency_observation_nonnegative",
			sql`(${table.costMinorUnits} IS NULL OR ${table.costMinorUnits} >= 0) AND (${table.durationMs} IS NULL OR ${table.durationMs} >= 0) AND (${table.ownerReviewMinutes} IS NULL OR ${table.ownerReviewMinutes} >= 0) AND ${table.policyViolationSeverity} >= 0`,
		),
		check(
			"chk_competency_observation_currency",
			sql`(${table.costMinorUnits} IS NULL AND ${table.costCurrency} IS NULL) OR (${table.costMinorUnits} IS NOT NULL AND ${table.costCurrency} IS NOT NULL AND length(${table.costCurrency}) = 3)`,
		),
		check(
			"chk_competency_observation_eligible_proof",
			sql`${table.eligibilityStatus} != 'eligible' OR (json_array_length(${table.evidenceRefs}) > 0 AND ${table.proofVerifiedAt} IS NOT NULL)`,
		),
	],
);

export const competencyObservationAttestations = sqliteTable(
	"competency_observation_attestations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		observationId: text("observation_id")
			.notNull()
			.references(() => competencyObservations.id, { onDelete: "cascade" }),
		principalType: text("principal_type", {
			enum: ["user", "api_key", "certification_service", "external_agent"],
		}).notNull(),
		principalId: text("principal_id").notNull(),
		verdict: text("verdict", { enum: ["supports", "rejects"] }).notNull(),
		verificationMethod: text("verification_method").notNull(),
		independenceVerified: integer("independence_verified", {
			mode: "boolean",
		}).notNull(),
		authenticatedAt: text("authenticated_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_competency_attestation_principal").on(
			table.observationId,
			table.principalType,
			table.principalId,
		),
		index("idx_competency_attestation_org_principal").on(
			table.organizationId,
			table.principalType,
			table.principalId,
		),
		check(
			"chk_competency_attestation_principal",
			sql`${table.principalType} IN ('user', 'api_key', 'certification_service', 'external_agent')`,
		),
		check(
			"chk_competency_attestation_verdict",
			sql`${table.verdict} IN ('supports', 'rejects')`,
		),
		check(
			"chk_competency_attestation_independence",
			sql`${table.independenceVerified} IN (0, 1)`,
		),
	],
);

/**
 * Monotonic fence for every certification fact that can change readiness.
 * Proposals and settlements capture this revision and authority mutations CAS
 * against it, preventing observations or attestations appended after a read
 * from slipping through the final D1 batch.
 */
export const earnedDelegationEvidenceRevisions = sqliteTable(
	"earned_delegation_evidence_revisions",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull().default(1),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		primaryKey({ columns: [table.organizationId, table.tediId] }),
		check(
			"chk_earned_delegation_evidence_revision",
			sql`${table.revision} > 0`,
		),
	],
);

export type CompetencyObservationRow =
	typeof competencyObservations.$inferSelect;
export type CompetencyObservationAttestationRow =
	typeof competencyObservationAttestations.$inferSelect;
