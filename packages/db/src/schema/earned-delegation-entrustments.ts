import {
	DECISION_AUTHORITY_ACTOR_TYPES,
	ENTRUSTMENT_LEVELS,
	ENTRUSTMENT_STATUSES,
	type EntrustmentScope,
	OWNER_PERMISSION_SETTINGS,
} from "@tedix/api-contract/schemas/earned-delegation";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { promotionDecisions } from "./earned-delegation-promotions";
import {
	entrustableActivities,
	tediRoleAssignments,
} from "./earned-delegation-roles";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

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

export type TediEntrustmentRow = typeof tediEntrustmentGrants.$inferSelect;
export type TediOwnerPermissionRow = typeof tediOwnerPermissions.$inferSelect;
