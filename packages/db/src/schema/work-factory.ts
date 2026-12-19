import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import {
	WORK_BUDGET_MODE_VALUES,
	WORK_BUDGET_SCOPE_VALUES,
} from "./work-budget";
import { workItems } from "./work-items";

export const WORK_ADMISSION_DECISION_VALUES = ["admitted", "rejected"] as const;
export type WorkAdmissionDecision =
	(typeof WORK_ADMISSION_DECISION_VALUES)[number];

export const WORK_RESERVATION_STATE_VALUES = [
	"active",
	"released",
	"consumed",
	"expired",
] as const;
export type WorkReservationState =
	(typeof WORK_RESERVATION_STATE_VALUES)[number];

export const workResourcePools = sqliteTable(
	"work_resource_pools",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		resourceKey: text("resource_key").notNull(),
		allocationMode: text("allocation_mode", {
			enum: ["exclusive", "capacity"] as const,
		}).notNull(),
		capacity: integer("capacity").notNull(),
		ownerRef: text("owner_ref"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		uniqueIndex("uniq_work_resource_pool_key").on(
			table.orgId,
			table.resourceKey,
		),
		uniqueIndex("uniq_work_resource_pool_org_id").on(table.orgId, table.id),
		check("chk_work_resource_pool_capacity", sql`${table.capacity} > 0`),
		check(
			"chk_work_resource_pool_mode",
			sql`${table.allocationMode} <> 'exclusive' OR ${table.capacity} = 1`,
		),
	],
);

export const workResourceRequirements = sqliteTable(
	"work_resource_requirements",
	{
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: integer("quantity").notNull().default(1),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.orgId, table.workItemId, table.resourceKey] }),
		foreignKey({
			name: "fk_work_resource_requirement_item",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "fk_work_resource_requirement_pool",
			columns: [table.orgId, table.resourceKey],
			foreignColumns: [workResourcePools.orgId, workResourcePools.resourceKey],
		}).onDelete("restrict"),
		check("chk_work_resource_requirement_quantity", sql`${table.quantity} > 0`),
	],
);

export const workBudgetEnvelopes = sqliteTable(
	"work_budget_envelopes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		scopeType: text("scope_type", { enum: WORK_BUDGET_SCOPE_VALUES }).notNull(),
		scopeId: text("scope_id").notNull(),
		limitMicros: integer("limit_micros").notNull(),
		reservationMicros: integer("reservation_micros").notNull(),
		currency: text("currency").notNull().default("USD"),
		mode: text("mode", { enum: WORK_BUDGET_MODE_VALUES })
			.notNull()
			.default("stop"),
		/** Created by Work cost accounting instead of the admission specification. */
		automatic: integer("automatic", { mode: "boolean" })
			.notNull()
			.default(false),
		/** Highest alert percent already announced for the current limit; 0 after a limit change. */
		alertedPercent: integer("alerted_percent").notNull().default(0),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		uniqueIndex("uniq_work_budget_scope").on(
			table.orgId,
			table.scopeType,
			table.scopeId,
		),
		uniqueIndex("uniq_work_budget_org_id").on(table.orgId, table.id),
		index("idx_work_budget_org_enabled").on(table.orgId, table.enabled),
		check("chk_work_budget_limit", sql`${table.limitMicros} >= 0`),
		check(
			"chk_work_budget_reservation",
			sql`${table.reservationMicros} >= 0 AND ${table.reservationMicros} <= ${table.limitMicros}`,
		),
	],
);

export const workAdmissions = sqliteTable(
	"work_admissions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		workItemVersion: integer("work_item_version").notNull(),
		admissionSpecRevision: text("admission_spec_revision").notNull(),
		executorType: text("executor_type", {
			enum: ["human", "tedi", "external_agent"] as const,
		}).notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		decision: text("decision", {
			enum: WORK_ADMISSION_DECISION_VALUES,
		}).notNull(),
		rejectionCode: text("rejection_code"),
		rejectionReason: text("rejection_reason"),
		rejectionKey: text("rejection_key"),
		maxCostMicros: integer("max_cost_micros"),
		decidedAt: text("decided_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_admission_item",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("restrict"),
		uniqueIndex("uniq_work_admission_org_item_id").on(
			table.orgId,
			table.workItemId,
			table.id,
		),
		uniqueIndex("uniq_work_admission_rejection_key").on(
			table.orgId,
			table.rejectionKey,
		),
		index("idx_work_admission_executor_time").on(
			table.orgId,
			table.executorType,
			table.executorId,
			table.createdAt,
		),
		index("idx_work_admission_item_time").on(
			table.orgId,
			table.workItemId,
			table.createdAt,
		),
		check(
			"chk_work_admission_identity",
			sql`(${table.executorType} IN ('human', 'tedi') AND ${table.executorSessionId} IS NULL AND ${table.externalSessionKey} IS NULL) OR (${table.executorType} = 'external_agent' AND ${table.executorSessionId} IS NOT NULL AND ${table.externalSessionKey} IS NOT NULL)`,
		),
		check(
			"chk_work_admission_decision",
			sql`(${table.decision} = 'admitted' AND ${table.rejectionCode} IS NULL AND ${table.rejectionReason} IS NULL AND ${table.rejectionKey} IS NULL) OR (${table.decision} = 'rejected' AND ${table.rejectionCode} IS NOT NULL AND ${table.rejectionReason} IS NOT NULL AND ${table.rejectionKey} IS NOT NULL)`,
		),
	],
);

export const workResourceReservations = sqliteTable(
	"work_resource_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		poolId: text("pool_id").notNull(),
		poolVersion: integer("pool_version").notNull(),
		resourceKey: text("resource_key").notNull(),
		quantity: integer("quantity").notNull(),
		state: text("state", { enum: WORK_RESERVATION_STATE_VALUES })
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		foreignKey({
			name: "fk_work_resource_reservation_admission",
			columns: [table.orgId, table.workItemId, table.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		}).onDelete("restrict"),
		foreignKey({
			name: "fk_work_resource_reservation_pool",
			columns: [table.orgId, table.poolId],
			foreignColumns: [workResourcePools.orgId, workResourcePools.id],
		}).onDelete("restrict"),
		uniqueIndex("uniq_work_resource_reservation_admission_key").on(
			table.admissionId,
			table.resourceKey,
		),
		index("idx_work_resource_reservation_pool_active").on(
			table.orgId,
			table.poolId,
			table.state,
			table.expiresAt,
		),
		check("chk_work_resource_reservation_quantity", sql`${table.quantity} > 0`),
	],
);

export const workBudgetReservations = sqliteTable(
	"work_budget_reservations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		admissionId: text("admission_id").notNull(),
		workItemId: text("work_item_id").notNull(),
		envelopeId: text("envelope_id").notNull(),
		envelopeVersion: integer("envelope_version").notNull(),
		amountMicros: integer("amount_micros").notNull(),
		consumedMicros: integer("consumed_micros"),
		state: text("state", { enum: WORK_RESERVATION_STATE_VALUES })
			.notNull()
			.default("active"),
		reservedAt: text("reserved_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		foreignKey({
			name: "fk_work_budget_reservation_admission",
			columns: [table.orgId, table.workItemId, table.admissionId],
			foreignColumns: [
				workAdmissions.orgId,
				workAdmissions.workItemId,
				workAdmissions.id,
			],
		}).onDelete("restrict"),
		foreignKey({
			name: "fk_work_budget_reservation_envelope",
			columns: [table.orgId, table.envelopeId],
			foreignColumns: [workBudgetEnvelopes.orgId, workBudgetEnvelopes.id],
		}).onDelete("restrict"),
		uniqueIndex("uniq_work_budget_reservation_admission_envelope").on(
			table.admissionId,
			table.envelopeId,
		),
		index("idx_work_budget_reservation_envelope_active").on(
			table.orgId,
			table.envelopeId,
			table.state,
			table.expiresAt,
		),
		check(
			"chk_work_budget_reservation_amount",
			sql`${table.amountMicros} >= 0`,
		),
	],
);

export type WorkResourcePool = typeof workResourcePools.$inferSelect;
export type WorkResourceRequirement =
	typeof workResourceRequirements.$inferSelect;
export type WorkBudgetEnvelope = typeof workBudgetEnvelopes.$inferSelect;
export type WorkAdmission = typeof workAdmissions.$inferSelect;
export type WorkResourceReservation =
	typeof workResourceReservations.$inferSelect;
export type WorkBudgetReservation = typeof workBudgetReservations.$inferSelect;
