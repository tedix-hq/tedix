import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { projects } from "./projects";
import {
	WORK_CASE_STAGE_VALUES,
	WORK_HEALTH_STATUS_VALUES,
} from "./work-case-status";
import { workItems } from "./work-items";

export const workCases = sqliteTable(
	"work_cases",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		projectId: text("project_id"),
		objectiveId: text("objective_id"),
		title: text("title").notNull(),
		description: text("description"),
		kind: text("kind").notNull(),
		stage: text("stage", { enum: WORK_CASE_STAGE_VALUES })
			.notNull()
			.default("investigating"),
		accountableOwnerType: text("accountable_owner_type", {
			enum: ["user", "tedi", "system"] as const,
		}).notNull(),
		accountableOwnerId: text("accountable_owner_id").notNull(),
		openedAt: text("opened_at").notNull(),
		targetResolutionAt: text("target_resolution_at"),
		proofRef: text("proof_ref"),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		closedAt: text("closed_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		uniqueIndex("uniq_work_cases_org_id").on(table.orgId, table.id),
		foreignKey({
			name: "fk_work_case_project",
			columns: [table.orgId, table.projectId],
			foreignColumns: [projects.orgId, projects.id],
		}).onDelete("restrict"),
		index("idx_work_cases_org_stage").on(
			table.orgId,
			table.stage,
			table.createdAt,
		),
		index("idx_work_cases_project").on(table.orgId, table.projectId),
		check("chk_work_case_owner", sql`length(${table.accountableOwnerId}) > 0`),
	],
);

export const workCaseItems = sqliteTable(
	"work_case_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		caseId: text("case_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		rationale: text("rationale"),
		discoveredAt: text("discovered_at").notNull(),
	},
	(table) => [
		uniqueIndex("uniq_work_case_item").on(
			table.orgId,
			table.caseId,
			table.workItemId,
		),
		foreignKey({
			name: "fk_work_case_item_case",
			columns: [table.orgId, table.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "fk_work_case_item_work",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		index("idx_work_case_items_work").on(table.orgId, table.workItemId),
	],
);

export const workProjectHealthJudgments = sqliteTable(
	"work_project_health_judgments",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: WORK_HEALTH_STATUS_VALUES }).notNull(),
		summary: text("summary").notNull(),
		targetAt: text("target_at"),
		actorType: text("actor_type", {
			enum: ["user", "tedi", "external_agent", "system"] as const,
		}).notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		actorExternalSessionKey: text("actor_external_session_key"),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		observedAt: text("observed_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_project_health_project",
			columns: [table.orgId, table.projectId],
			foreignColumns: [projects.orgId, projects.id],
		}).onDelete("restrict"),
		index("idx_work_project_health_observed").on(
			table.orgId,
			table.projectId,
			table.observedAt,
		),
	],
);

export type WorkCase = typeof workCases.$inferSelect;
export type NewWorkCase = typeof workCases.$inferInsert;

export type WorkCaseItem = typeof workCaseItems.$inferSelect;
export type WorkProjectHealthJudgment =
	typeof workProjectHealthJudgments.$inferSelect;
