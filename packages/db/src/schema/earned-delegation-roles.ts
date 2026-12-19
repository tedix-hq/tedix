import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	ENTRUSTMENT_LEVELS,
	type EvidencePolicy,
} from "@tedix/api-contract/schemas/earned-delegation";
import { TEDI_CAREER_STAGES } from "@tedix/api-contract/schemas/tedi-career-stage";
import { sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { roleTemplates } from "./role-templates";
import { tedis } from "./tedis";

export const tediRoleAssignments = sqliteTable(
	"tedi_role_assignments",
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
		roleTemplateId: text("role_template_id").references(
			() => roleTemplates.id,
			{ onDelete: "set null" },
		),
		roleKey: text("role_key").notNull(),
		roleName: text("role_name").notNull(),
		status: text("status", { enum: ["active", "ended"] })
			.notNull()
			.default("active"),
		careerStage: text("career_stage", { enum: TEDI_CAREER_STAGES })
			.notNull()
			.default("shadow"),
		assignedAt: text("assigned_at").notNull(),
		stageChangedAt: text("stage_changed_at").notNull(),
		endedAt: text("ended_at"),
		revision: integer("revision").notNull().default(1),
		/** Canonical decision points back to this row; query application verifies it. */
		lastDecisionId: text("last_decision_id"),
		evidenceSnapshotHash: text("evidence_snapshot_hash"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_tedi_role_assignment_instance").on(
			table.tediId,
			table.roleKey,
			table.assignedAt,
		),
		uniqueIndex("uniq_tedi_role_assignment_active")
			.on(table.tediId)
			.where(sql`${table.status} = 'active'`),
		index("idx_tedi_role_assignment_org_stage").on(
			table.organizationId,
			table.careerStage,
		),
		check(
			"chk_tedi_role_assignment_status",
			sql`${table.status} IN ('active', 'ended')`,
		),
		check(
			"chk_tedi_role_assignment_stage",
			sql`${table.careerStage} IN ('shadow', 'apprentice', 'operator', 'specialist', 'lead', 'executive')`,
		),
		check("chk_tedi_role_assignment_revision", sql`${table.revision} > 0`),
		check(
			"chk_tedi_role_assignment_end",
			sql`(${table.status} = 'active' AND ${table.endedAt} IS NULL) OR (${table.status} = 'ended' AND ${table.endedAt} IS NOT NULL)`,
		),
		check(
			"chk_tedi_role_assignment_earned_stage",
			sql`${table.careerStage} = 'shadow' OR (${table.lastDecisionId} IS NOT NULL AND ${table.evidenceSnapshotHash} IS NOT NULL)`,
		),
	],
);

export const entrustableActivities = sqliteTable(
	"entrustable_activities",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),
		key: text("key").notNull(),
		version: integer("version").notNull().default(1),
		supersedesId: text("supersedes_id").references(
			(): AnySQLiteColumn => entrustableActivities.id,
			{ onDelete: "restrict" },
		),
		roleTemplateId: text("role_template_id").references(
			() => roleTemplates.id,
			{ onDelete: "set null" },
		),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["active", "retired"] })
			.notNull()
			.default("active"),
		taskFamily: text("task_family").notNull(),
		riskLevel: text("risk_level", {
			enum: ["low", "medium", "high", "critical"],
		}).notNull(),
		maximumLevel: text("maximum_level", { enum: ENTRUSTMENT_LEVELS }).notNull(),
		actionPatterns: text("action_patterns", { mode: "json" })
			.$type<string[]>()
			.notNull(),
		toolIds: text("tool_ids", { mode: "json" }).$type<string[]>().notNull(),
		rubric: text("rubric", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull(),
		rubricHash: text("rubric_hash").notNull(),
		evidencePolicy: text("evidence_policy", { mode: "json" })
			.$type<EvidencePolicy>()
			.notNull(),
		evidencePolicyHash: text("evidence_policy_hash").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_entrustable_activity_platform_version")
			.on(table.key, table.version)
			.where(sql`${table.organizationId} IS NULL`),
		uniqueIndex("uniq_entrustable_activity_org_version")
			.on(table.organizationId, table.key, table.version)
			.where(sql`${table.organizationId} IS NOT NULL`),
		uniqueIndex("uniq_entrustable_activity_platform_head")
			.on(table.key)
			.where(
				sql`${table.organizationId} IS NULL AND ${table.status} = 'active'`,
			),
		uniqueIndex("uniq_entrustable_activity_org_head")
			.on(table.organizationId, table.key)
			.where(
				sql`${table.organizationId} IS NOT NULL AND ${table.status} = 'active'`,
			),
		index("idx_entrustable_activity_risk").on(table.riskLevel),
		check("chk_entrustable_activity_version", sql`${table.version} > 0`),
		check(
			"chk_entrustable_activity_status",
			sql`${table.status} IN ('active', 'retired')`,
		),
		check(
			"chk_entrustable_activity_risk",
			sql`${table.riskLevel} IN ('low', 'medium', 'high', 'critical')`,
		),
		check(
			"chk_entrustable_activity_max_level",
			sql`${table.maximumLevel} IN ('observe', 'recommend', 'execute_preapproved', 'execute_reviewed', 'autonomous', 'delegate')`,
		),
	],
);

export type TediRoleAssignmentRow = typeof tediRoleAssignments.$inferSelect;
export type EntrustableActivityRow = typeof entrustableActivities.$inferSelect;
