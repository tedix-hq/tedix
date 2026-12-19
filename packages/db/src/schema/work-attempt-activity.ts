import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { workItems } from "./work-items";

export const WORK_ATTEMPT_STEP_KIND_VALUES = [
	"started",
	"message",
	"command",
	"tool",
	"file_change",
	"error",
	"follow_up",
	"question",
	"stopped",
	"finished",
] as const;
export type WorkAttemptStepKind =
	(typeof WORK_ATTEMPT_STEP_KIND_VALUES)[number];

/** One row per step a run reports while it works on a Work Item. */
export const workAttemptSteps = sqliteTable(
	"work_attempt_steps",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		seq: integer("seq").notNull(),
		/** When the step happened on the runner, in epoch milliseconds. */
		at: integer("at").notNull(),
		kind: text("kind", { enum: WORK_ATTEMPT_STEP_KIND_VALUES }).notNull(),
		text: text("text").notNull(),
		/** The short answers a `question` step offers; null for any other step. */
		choices: text("choices", { mode: "json" }).$type<string[]>(),
	},
	(table) => [
		uniqueIndex("uniq_work_attempt_step_seq").on(table.attemptId, table.seq),
		index("idx_work_attempt_steps_item_attempt_seq").on(
			table.workItemId,
			table.attemptId,
			table.seq,
		),
	],
);

export type WorkAttemptStepRow = typeof workAttemptSteps.$inferSelect;
export type NewWorkAttemptStepRow = typeof workAttemptSteps.$inferInsert;

export const WORK_ATTEMPT_MESSAGE_KIND_VALUES = ["follow_up", "stop"] as const;
export type WorkAttemptMessageKind =
	(typeof WORK_ATTEMPT_MESSAGE_KIND_VALUES)[number];

export const WORK_ATTEMPT_MESSAGE_SENDER_TYPE_VALUES = [
	"user",
	"tedi",
	"external_agent",
] as const;
export type WorkAttemptMessageSenderType =
	(typeof WORK_ATTEMPT_MESSAGE_SENDER_TYPE_VALUES)[number];

/** What a person or tedi sends to a run in progress: a follow-up or a stop. */
export const workAttemptMessages = sqliteTable(
	"work_attempt_messages",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		kind: text("kind", { enum: WORK_ATTEMPT_MESSAGE_KIND_VALUES }).notNull(),
		body: text("body").notNull().default(""),
		senderType: text("sender_type", {
			enum: WORK_ATTEMPT_MESSAGE_SENDER_TYPE_VALUES,
		}).notNull(),
		senderId: text("sender_id").notNull(),
		/**
		 * A follow-up that should not wait for the agent's current turn: the
		 * runner stops that turn and starts the next one with this message.
		 */
		interrupt: integer("interrupt", { mode: "boolean" })
			.notNull()
			.default(false),
		createdAt: text("created_at").notNull(),
		/** Set when the runner holding the Attempt has received the message. */
		deliveredAt: text("delivered_at"),
		/** Set when the runner reports that it acted on the message. */
		appliedAt: text("applied_at"),
	},
	(table) => [
		index("idx_work_attempt_messages_attempt_delivered").on(
			table.attemptId,
			table.deliveredAt,
		),
	],
);

export type WorkAttemptMessageRow = typeof workAttemptMessages.$inferSelect;
export type NewWorkAttemptMessageRow = typeof workAttemptMessages.$inferInsert;

export const WORK_ATTEMPT_INSPECTION_OPERATION_VALUES = [
	"status",
	"diff",
	"read",
] as const;
export type WorkAttemptInspectionOperation =
	(typeof WORK_ATTEMPT_INSPECTION_OPERATION_VALUES)[number];

export const WORK_ATTEMPT_INSPECTION_STATUS_VALUES = [
	"requested",
	"reported",
] as const;
export type WorkAttemptInspectionStatus =
	(typeof WORK_ATTEMPT_INSPECTION_STATUS_VALUES)[number];

/**
 * A bounded live repository inspection: a viewer asks, the runner holding the
 * Attempt answers inside the request's short expiry. The row binds org, Work
 * Item, Attempt and the executor identity the request was created under, so a
 * stale or replaced Attempt can never receive a report it did not ask for.
 */
export const workAttemptInspections = sqliteTable(
	"work_attempt_inspections",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		executorId: text("executor_id").notNull(),
		executorSessionId: text("executor_session_id"),
		externalSessionKey: text("external_session_key"),
		machineName: text("machine_name"),
		/** Repository identity bound to the Work Item's provenance, if any. */
		repository: text("repository"),
		operation: text("operation", {
			enum: WORK_ATTEMPT_INSPECTION_OPERATION_VALUES,
		}).notNull(),
		path: text("path"),
		status: text("status", { enum: WORK_ATTEMPT_INSPECTION_STATUS_VALUES })
			.notNull()
			.default("requested"),
		/** The bounded observation the runner reported; null while it waits. */
		resultJson: text("result_json", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		/** Idempotency key chosen by the viewer's request. */
		clientRequestId: text("client_request_id").notNull(),
		createdAt: text("created_at").notNull(),
		/** Set when the claim was first handed to the runner. */
		claimedAt: text("claimed_at"),
		reportedAt: text("reported_at"),
		expiresAt: text("expires_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_attempt_inspection_item_org",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		uniqueIndex("uniq_work_attempt_inspection_request").on(
			table.orgId,
			table.workItemId,
			table.clientRequestId,
		),
		index("idx_work_attempt_inspection_attempt_status").on(
			table.attemptId,
			table.status,
		),
	],
);

export type WorkAttemptInspectionRow =
	typeof workAttemptInspections.$inferSelect;
export type NewWorkAttemptInspectionRow =
	typeof workAttemptInspections.$inferInsert;
