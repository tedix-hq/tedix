import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import {
	WORK_EXECUTOR_TYPE_VALUES,
	WORK_ITEM_KIND_VALUES,
	WORK_ITEM_RISK_LEVEL_VALUES,
} from "./work-item-enums";
import { workItems } from "./work-items";

export const WORK_ATTEMPT_RUNTIME_STATE_VALUES = [
	"queued",
	"running",
	"waiting",
	"retrying",
	"failed",
	"expired",
	"finished",
	"cancelled",
] as const;
export type WorkAttemptRuntimeState =
	(typeof WORK_ATTEMPT_RUNTIME_STATE_VALUES)[number];

export const WORK_ATTEMPT_OUTCOME_VALUES = [
	"waiting_on_user",
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"cancelled",
	"expired",
] as const;
export type WorkAttemptOutcome = (typeof WORK_ATTEMPT_OUTCOME_VALUES)[number];

/** Which routing mechanism picked an Attempt's settings. */
export const WORK_ATTEMPT_OUTCOME_DECIDER_VALUES = [
	"clef",
	"rules",
	"explore",
] as const;
export type WorkAttemptOutcomeDecider =
	(typeof WORK_ATTEMPT_OUTCOME_DECIDER_VALUES)[number];

export const workAttempts = sqliteTable(
	"work_attempts",
	{
		id: text("id").primaryKey(),
		admissionId: text("admission_id"),
		workItemId: text("work_item_id").notNull(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		executorType: text("executor_type", {
			enum: WORK_EXECUTOR_TYPE_VALUES,
		}).notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		runId: text("run_id"),
		runtimeState: text("runtime_state", {
			enum: WORK_ATTEMPT_RUNTIME_STATE_VALUES,
		})
			.notNull()
			.default("running"),
		outcome: text("outcome", { enum: WORK_ATTEMPT_OUTCOME_VALUES }),
		attemptNumber: integer("attempt_number").notNull(),
		startedAt: text("started_at").notNull(),
		heartbeatAt: text("heartbeat_at").notNull(),
		expiresAt: text("expires_at"),
		finishedAt: text("finished_at"),
		summary: text("summary"),
		version: integer("version").notNull().default(1),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(table) => [
		foreignKey({
			name: "fk_work_attempt_item_org",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		uniqueIndex("uniq_work_attempt_number").on(
			table.orgId,
			table.workItemId,
			table.attemptNumber,
		),
		uniqueIndex("uniq_work_attempt_admission").on(table.admissionId),
		uniqueIndex("uniq_work_attempt_active")
			.on(table.orgId, table.workItemId)
			.where(
				sql`${table.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')`,
			),
		index("idx_work_attempt_executor_state").on(
			table.orgId,
			table.executorType,
			table.executorId,
			table.runtimeState,
		),
		index("idx_work_attempt_expiry").on(table.runtimeState, table.expiresAt),
		index("idx_work_attempt_org_started").on(table.orgId, table.startedAt),
		index("idx_work_attempt_org_item_heartbeat").on(
			table.orgId,
			table.workItemId,
			table.heartbeatAt,
		),
		index("idx_work_attempt_org_item_started").on(
			table.orgId,
			table.workItemId,
			sql`started_at DESC`,
			sql`id DESC`,
		),
		// Live-Attempt lists filter by runtime state; through org_started they
		// walked every Attempt the organization ever made.
		index("idx_work_attempt_org_state_started").on(
			table.orgId,
			table.runtimeState,
			table.startedAt,
		),
		// 'human' is allowed here and in drizzle-pg (20261126010000). The D1
		// chain in drizzle/ keeps the older CHECK (tedi/external_agent only):
		// its widening rebuild exceeded D1's CPU limit and was emptied in
		// 20261123181318_human-release-attempts, so D1 refuses human Attempts.
		check(
			"chk_work_attempt_identity",
			sql`(${table.executorType} IN ('human', 'tedi') AND ${table.executorSessionId} IS NULL AND ${table.externalSessionKey} IS NULL) OR (${table.executorType} = 'external_agent' AND ${table.executorSessionId} IS NOT NULL AND ${table.externalSessionKey} IS NOT NULL)`,
		),
		check(
			"chk_work_attempt_terminal_state",
			sql`(${table.runtimeState} IN ('failed', 'expired', 'finished', 'cancelled') AND ${table.finishedAt} IS NOT NULL AND ${table.outcome} IS NOT NULL) OR (${table.runtimeState} IN ('queued', 'running', 'waiting', 'retrying') AND ${table.finishedAt} IS NULL AND ${table.outcome} IS NULL)`,
		),
	],
);

export type WorkAttempt = typeof workAttempts.$inferSelect;
export type NewWorkAttempt = typeof workAttempts.$inferInsert;

/**
 * One durable outcome row per settled Attempt, written by the settlement
 * batch itself. It denormalizes the task features (kind, risk, size, tags,
 * project), the settings used (executor, tool, model, effort, decider), usage
 * (tokens, cost), wall time, and the outcome so routing learning can compare
 * attempts without joining back through attempt metadata JSON.
 */
export const workAttemptOutcomes = sqliteTable(
	"work_attempt_outcomes",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id")
			.notNull()
			.references(() => workAttempts.id, { onDelete: "cascade" }),
		admissionId: text("admission_id"),
		attemptNumber: integer("attempt_number").notNull(),
		workKind: text("work_kind", { enum: WORK_ITEM_KIND_VALUES }).notNull(),
		riskLevel: text("risk_level", {
			enum: WORK_ITEM_RISK_LEVEL_VALUES,
		}).notNull(),
		projectId: text("project_id"),
		size: text("size"),
		tags: text("tags", { mode: "json" }).$type<string[]>(),
		/** Work Item version the Attempt was dispatched against. */
		workItemVersion: integer("work_item_version"),
		executorType: text("executor_type", {
			enum: WORK_EXECUTOR_TYPE_VALUES,
		}).notNull(),
		executorId: text("executor_id").notNull(),
		/** Harness actually run (devin/codex/claude/tedi); executor type otherwise. */
		tool: text("tool"),
		model: text("model"),
		effort: text("effort"),
		decider: text("decider", { enum: WORK_ATTEMPT_OUTCOME_DECIDER_VALUES }),
		tokensIn: integer("tokens_in"),
		tokensOut: integer("tokens_out"),
		/** Committed provider spend in micro-USD, when reported. */
		costMicros: integer("cost_micros"),
		/** Runner-estimated USD for the Attempt, when the runner reported it. */
		estimatedCostUsd: real("estimated_cost_usd"),
		startedAt: text("started_at").notNull(),
		finishedAt: text("finished_at").notNull(),
		wallTimeMs: integer("wall_time_ms"),
		outcome: text("outcome", { enum: WORK_ATTEMPT_OUTCOME_VALUES }).notNull(),
		/** Set when a later Attempt is admitted on the same Work Item. */
		reworkedAt: text("reworked_at"),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(table) => [
		foreignKey({
			name: "fk_work_attempt_outcome_item_org",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		uniqueIndex("uniq_work_attempt_outcome_attempt").on(table.attemptId),
		index("idx_work_attempt_outcome_org_grouping").on(
			table.orgId,
			table.workKind,
			table.tool,
			table.model,
			table.effort,
		),
		index("idx_work_attempt_outcome_org_finished").on(
			table.orgId,
			table.finishedAt,
		),
		index("idx_work_attempt_outcome_work_item").on(
			table.orgId,
			table.workItemId,
		),
	],
);

export type WorkAttemptOutcomeRow = typeof workAttemptOutcomes.$inferSelect;
export type NewWorkAttemptOutcomeRow = typeof workAttemptOutcomes.$inferInsert;
