import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	DECISION_AUTHORITY_ACTOR_TYPES,
	DELEGATION_ACTOR_TYPES,
	ENTRUSTMENT_LEVELS,
	ENTRUSTMENT_STATUSES,
	type EntrustmentScope,
	OWNER_PERMISSION_SETTINGS,
	PROMOTION_DECISION_KINDS,
	PROMOTION_DECISION_STATUSES,
} from "@tedix/api-contract/schemas/earned-delegation";
import { TEDI_CAREER_STAGES } from "@tedix/api-contract/schemas/tedi-career-stage";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { competencyObservations } from "./competency-observations";
import {
	entrustableActivities,
	tediRoleAssignments,
} from "./earned-delegation-roles";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const promotionDecisions = sqliteTable(
	"promotion_decisions",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		clientProposalId: text("client_proposal_id").notNull(),
		inputHash: text("input_hash").notNull(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		roleAssignmentId: text("role_assignment_id").references(
			() => tediRoleAssignments.id,
			{ onDelete: "restrict" },
		),
		activityId: text("activity_id").references(() => entrustableActivities.id, {
			onDelete: "restrict",
		}),
		kind: text("kind", { enum: PROMOTION_DECISION_KINDS }).notNull(),
		status: text("status", { enum: PROMOTION_DECISION_STATUSES })
			.notNull()
			.default("proposed"),
		fromCareerStage: text("from_career_stage", { enum: TEDI_CAREER_STAGES }),
		toCareerStage: text("to_career_stage", { enum: TEDI_CAREER_STAGES }),
		fromEntrustmentLevel: text("from_entrustment_level", {
			enum: ENTRUSTMENT_LEVELS,
		}),
		fromEntrustmentStatus: text("from_entrustment_status", {
			enum: ENTRUSTMENT_STATUSES,
		}),
		toEntrustmentLevel: text("to_entrustment_level", {
			enum: ENTRUSTMENT_LEVELS,
		}),
		targetRoleTemplateId: text("target_role_template_id"),
		targetRoleKey: text("target_role_key"),
		targetRoleName: text("target_role_name"),
		targetScope: text("target_scope", {
			mode: "json",
		}).$type<EntrustmentScope>(),
		targetExpiresAt: text("target_expires_at"),
		targetNextReviewAt: text("target_next_review_at"),
		expectedRoleRevision: integer("expected_role_revision"),
		expectedEntrustmentRevision: integer("expected_entrustment_revision"),
		evidenceObservationIds: text("evidence_observation_ids", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		evidenceRefs: text("evidence_refs", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		evidenceSnapshot: text("evidence_snapshot", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull(),
		proposedByType: text("proposed_by_type", {
			enum: DELEGATION_ACTOR_TYPES,
		}).notNull(),
		proposedById: text("proposed_by_id").notNull(),
		decidedByType: text("decided_by_type", {
			enum: DECISION_AUTHORITY_ACTOR_TYPES,
		}),
		decidedById: text("decided_by_id"),
		reason: text("reason"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		proposalExpiresAt: text("proposal_expires_at").notNull(),
		decidedAt: text("decided_at"),
		appliedAt: text("applied_at"),
	},
	(table) => [
		uniqueIndex("uniq_promotion_decision_org_client").on(
			table.organizationId,
			table.clientProposalId,
		),
		index("idx_promotion_decision_subject_status").on(
			table.tediId,
			table.status,
			table.createdAt,
		),
		index("idx_promotion_decision_org_kind").on(
			table.organizationId,
			table.kind,
			table.createdAt,
		),
		check(
			"chk_promotion_decision_kind",
			sql`${table.kind} IN ('promote', 'demote', 'grant', 'raise', 'restrict', 'revoke', 'recertify', 'reinstate', 'role_change')`,
		),
		check(
			"chk_promotion_decision_status",
			sql`${table.status} IN ('proposed', 'approved', 'rejected', 'applied', 'cancelled')`,
		),
		check(
			"chk_promotion_decision_from_entrustment_status",
			sql`(${table.kind} IN ('promote', 'demote', 'grant', 'role_change') AND ${table.fromEntrustmentStatus} IS NULL) OR (${table.kind} = 'raise' AND ${table.fromEntrustmentStatus} = 'active') OR (${table.kind} = 'recertify' AND ${table.fromEntrustmentStatus} = 'active') OR (${table.kind} = 'reinstate' AND ${table.fromEntrustmentStatus} IN ('restricted', 'expired')) OR (${table.kind} = 'restrict' AND ${table.fromEntrustmentStatus} = 'active') OR (${table.kind} = 'revoke' AND ${table.fromEntrustmentStatus} IN ('active', 'restricted', 'expired'))`,
		),
		check(
			"chk_promotion_decision_proposer",
			sql`${table.proposedByType} IN ('user', 'tedi', 'service', 'api_key', 'external_agent')`,
		),
		check(
			"chk_promotion_decision_disposer",
			sql`${table.decidedByType} IS NULL OR ${table.decidedByType} IN ('user', 'api_key', 'certification_service')`,
		),
		check(
			"chk_promotion_decision_evidence",
			sql`json_array_length(${table.evidenceRefs}) > 0`,
		),
		check(
			"chk_promotion_decision_promote_shape",
			sql`${table.kind} != 'promote' OR (${table.roleAssignmentId} IS NOT NULL AND ${table.activityId} IS NULL AND ${table.fromCareerStage} IS NOT NULL AND ${table.toCareerStage} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NULL AND ${table.toEntrustmentLevel} IS NULL AND json_array_length(${table.evidenceObservationIds}) > 0 AND (CASE ${table.toCareerStage} WHEN 'shadow' THEN 0 WHEN 'apprentice' THEN 1 WHEN 'operator' THEN 2 WHEN 'specialist' THEN 3 WHEN 'lead' THEN 4 WHEN 'executive' THEN 5 END) = (CASE ${table.fromCareerStage} WHEN 'shadow' THEN 0 WHEN 'apprentice' THEN 1 WHEN 'operator' THEN 2 WHEN 'specialist' THEN 3 WHEN 'lead' THEN 4 WHEN 'executive' THEN 5 END) + 1)`,
		),
		check(
			"chk_promotion_decision_demote_shape",
			sql`${table.kind} != 'demote' OR (${table.roleAssignmentId} IS NOT NULL AND ${table.activityId} IS NULL AND ${table.fromCareerStage} IS NOT NULL AND ${table.toCareerStage} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NULL AND ${table.toEntrustmentLevel} IS NULL AND (CASE ${table.toCareerStage} WHEN 'shadow' THEN 0 WHEN 'apprentice' THEN 1 WHEN 'operator' THEN 2 WHEN 'specialist' THEN 3 WHEN 'lead' THEN 4 WHEN 'executive' THEN 5 END) < (CASE ${table.fromCareerStage} WHEN 'shadow' THEN 0 WHEN 'apprentice' THEN 1 WHEN 'operator' THEN 2 WHEN 'specialist' THEN 3 WHEN 'lead' THEN 4 WHEN 'executive' THEN 5 END))`,
		),
		check(
			"chk_promotion_decision_grant_shape",
			sql`${table.kind} != 'grant' OR (${table.activityId} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NULL AND ${table.toEntrustmentLevel} IS NOT NULL AND ${table.targetScope} IS NOT NULL AND ${table.targetExpiresAt} IS NOT NULL AND ${table.targetNextReviewAt} IS NOT NULL AND ${table.fromCareerStage} IS NULL AND ${table.toCareerStage} IS NULL AND json_array_length(${table.evidenceObservationIds}) > 0)`,
		),
		check(
			"chk_promotion_decision_raise_shape",
			sql`${table.kind} != 'raise' OR (${table.activityId} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NOT NULL AND ${table.toEntrustmentLevel} IS NOT NULL AND ${table.targetScope} IS NOT NULL AND ${table.targetExpiresAt} IS NOT NULL AND ${table.targetNextReviewAt} IS NOT NULL AND ${table.fromCareerStage} IS NULL AND ${table.toCareerStage} IS NULL AND json_array_length(${table.evidenceObservationIds}) > 0 AND (CASE ${table.toEntrustmentLevel} WHEN 'observe' THEN 0 WHEN 'recommend' THEN 1 WHEN 'execute_preapproved' THEN 2 WHEN 'execute_reviewed' THEN 3 WHEN 'autonomous' THEN 4 WHEN 'delegate' THEN 5 END) > (CASE ${table.fromEntrustmentLevel} WHEN 'observe' THEN 0 WHEN 'recommend' THEN 1 WHEN 'execute_preapproved' THEN 2 WHEN 'execute_reviewed' THEN 3 WHEN 'autonomous' THEN 4 WHEN 'delegate' THEN 5 END))`,
		),
		check(
			"chk_promotion_decision_recertify_shape",
			sql`${table.kind} NOT IN ('recertify', 'reinstate') OR (${table.activityId} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NOT NULL AND ${table.toEntrustmentLevel} = ${table.fromEntrustmentLevel} AND ${table.targetScope} IS NOT NULL AND ${table.targetExpiresAt} IS NOT NULL AND ${table.targetNextReviewAt} IS NOT NULL AND ${table.fromCareerStage} IS NULL AND ${table.toCareerStage} IS NULL AND json_array_length(${table.evidenceObservationIds}) > 0)`,
		),
		check(
			"chk_promotion_decision_incident_shape",
			sql`${table.kind} NOT IN ('restrict', 'revoke') OR (${table.activityId} IS NOT NULL AND ${table.fromEntrustmentLevel} IS NOT NULL AND ${table.toEntrustmentLevel} IS NULL AND ${table.targetScope} IS NULL AND ${table.targetExpiresAt} IS NULL AND ${table.targetNextReviewAt} IS NULL AND ${table.fromCareerStage} IS NULL AND ${table.toCareerStage} IS NULL)`,
		),
		check(
			"chk_promotion_decision_role_change_shape",
			sql`${table.kind} != 'role_change' OR (${table.roleAssignmentId} IS NOT NULL AND ${table.activityId} IS NULL AND ${table.targetRoleKey} IS NOT NULL AND ${table.targetRoleName} IS NOT NULL AND ${table.fromCareerStage} IS NULL AND ${table.toCareerStage} IS NULL AND ${table.fromEntrustmentLevel} IS NULL AND ${table.toEntrustmentLevel} IS NULL)`,
		),
		check(
			"chk_promotion_decision_target_role_fields",
			sql`${table.kind} = 'role_change' OR (${table.targetRoleTemplateId} IS NULL AND ${table.targetRoleKey} IS NULL AND ${table.targetRoleName} IS NULL)`,
		),
		check(
			"chk_promotion_decision_target_scope_fields",
			sql`${table.kind} IN ('grant', 'raise', 'recertify', 'reinstate') OR (${table.targetScope} IS NULL AND ${table.targetExpiresAt} IS NULL AND ${table.targetNextReviewAt} IS NULL)`,
		),
		check(
			"chk_promotion_decision_settlement",
			sql`${table.status} IN ('proposed', 'cancelled') OR (${table.decidedByType} IS NOT NULL AND ${table.decidedById} IS NOT NULL AND ${table.decidedAt} IS NOT NULL)`,
		),
		check(
			"chk_promotion_decision_application",
			sql`${table.status} != 'applied' OR ${table.appliedAt} IS NOT NULL`,
		),
		check(
			"chk_promotion_decision_independence",
			sql`${table.decidedById} IS NULL OR ${table.decidedByType} != ${table.proposedByType} OR ${table.decidedById} != ${table.proposedById}`,
		),
	],
);

export const promotionDecisionObservations = sqliteTable(
	"promotion_decision_observations",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		decisionId: text("decision_id")
			.notNull()
			.references(() => promotionDecisions.id, { onDelete: "cascade" }),
		observationId: text("observation_id")
			.notNull()
			.references(() => competencyObservations.id, { onDelete: "cascade" }),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_promotion_decision_observation").on(
			table.decisionId,
			table.observationId,
		),
		index("idx_promotion_decision_observation_org").on(table.organizationId),
	],
);

export const tediEntrustmentGrants = sqliteTable(
	"tedi_entrustment_grants",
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
		roleAssignmentId: text("role_assignment_id").references(
			() => tediRoleAssignments.id,
			{ onDelete: "restrict" },
		),
		activityId: text("activity_id")
			.notNull()
			.references(() => entrustableActivities.id, { onDelete: "restrict" }),
		level: text("level", { enum: ENTRUSTMENT_LEVELS })
			.notNull()
			.default("observe"),
		status: text("status", { enum: ENTRUSTMENT_STATUSES })
			.notNull()
			.default("active"),
		scope: text("scope", { mode: "json" }).$type<EntrustmentScope>().notNull(),
		revision: integer("revision").notNull().default(1),
		lastCertifiedAt: text("last_certified_at"),
		expiresAt: text("expires_at"),
		nextReviewAt: text("next_review_at").notNull(),
		restrictedAt: text("restricted_at"),
		reason: text("reason"),
		lastDecisionId: text("last_decision_id")
			.notNull()
			.references(() => promotionDecisions.id, { onDelete: "restrict" }),
		activityVersion: integer("activity_version").notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
		evidenceSnapshotHash: text("evidence_snapshot_hash").notNull(),
		grantedByType: text("granted_by_type", {
			enum: DECISION_AUTHORITY_ACTOR_TYPES,
		}).notNull(),
		grantedById: text("granted_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_tedi_entrustment_grant_activity").on(
			table.tediId,
			table.activityId,
		),
		index("idx_tedi_entrustment_grant_org_status").on(
			table.organizationId,
			table.status,
		),
		index("idx_tedi_entrustment_grant_expiry").on(
			table.status,
			table.expiresAt,
		),
		check(
			"chk_tedi_entrustment_grant_level",
			sql`${table.level} IN ('observe', 'recommend', 'execute_preapproved', 'execute_reviewed', 'autonomous', 'delegate')`,
		),
		check(
			"chk_tedi_entrustment_grant_status",
			sql`${table.status} IN ('active', 'restricted', 'expired', 'revoked')`,
		),
		check(
			"chk_tedi_entrustment_grant_revision",
			sql`${table.revision} > 0 AND ${table.activityVersion} > 0`,
		),
		check(
			"chk_tedi_entrustment_grant_authority",
			sql`${table.grantedByType} IN ('user', 'api_key', 'certification_service')`,
		),
	],
);

/**
 * An owner's direct setting for one permission of one tedi, kept apart from the
 * evidence-backed grants so an earned record is never rewritten by a
 * toggle. `granted` turns the activity on without competency evidence;
 * `removed` suspends an earned grant. No row means the earned grant decides.
 * The row is bound to one activity version: a superseded activity is retired,
 * so its owner grant stops applying, as an earned grant does.
 */
export const tediOwnerPermissions = sqliteTable(
	"tedi_owner_permissions",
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
		activityId: text("activity_id")
			.notNull()
			.references(() => entrustableActivities.id, { onDelete: "restrict" }),
		setting: text("setting", { enum: OWNER_PERMISSION_SETTINGS }).notNull(),
		revision: integer("revision").notNull().default(1),
		setByUserId: text("set_by_user_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_tedi_owner_permission_activity").on(
			table.tediId,
			table.activityId,
		),
		index("idx_tedi_owner_permission_org").on(
			table.organizationId,
			table.tediId,
		),
		check(
			"chk_tedi_owner_permission_setting",
			sql`${table.setting} IN ('granted', 'removed')`,
		),
		check("chk_tedi_owner_permission_revision", sql`${table.revision} > 0`),
	],
);

export type PromotionDecisionRow = typeof promotionDecisions.$inferSelect;
export type PromotionDecisionObservationRow =
	typeof promotionDecisionObservations.$inferSelect;
export type TediEntrustmentRow = typeof tediEntrustmentGrants.$inferSelect;
export type TediOwnerPermissionRow = typeof tediOwnerPermissions.$inferSelect;
