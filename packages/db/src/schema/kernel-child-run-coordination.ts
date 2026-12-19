import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { tediApprovalRequests } from "./approvals";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES = [
	"pending",
	"escalated",
] as const;

/**
 * Rebuildable Home rendering projection for delegated-child approval blocks.
 *
 * `tedi_approval_requests` remains the canonical approval state machine. This
 * table only persists the parent-conversation placement and escalation urgency
 * that previously lived solely in KernelDO storage. Readers must join the
 * canonical request and require `status = pending`, so a dropped projection
 * clear can never leave a resolved approval visible in Home.
 */
export const kernelHomeApprovalMirrors = sqliteTable(
	"kernel_home_approval_mirrors",
	{
		/** Deterministic `${parentConversationId}:${childRunId}:${approvalRequestId}`. */
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		approvalRequestId: text("approval_request_id")
			.notNull()
			.references(() => tediApprovalRequests.id, { onDelete: "cascade" }),
		delegatedTediId: text("delegated_tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		status: text("status", {
			enum: KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES,
		})
			.notNull()
			.default("pending"),
		blockedAt: text("blocked_at").notNull(),
		escalateAt: integer("escalate_at").notNull(),
		escalatedAt: text("escalated_at"),
		clearedAt: text("cleared_at"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_kernel_home_approval_mirrors_active")
			.on(
				table.organizationId,
				table.parentConversationId,
				table.status,
				table.updatedAt,
			)
			.where(sql`cleared_at is null`),
		index("idx_kernel_home_approval_mirrors_child").on(
			table.organizationId,
			table.parentConversationId,
			table.childRunId,
		),
	],
);
export type KernelHomeApprovalMirror =
	typeof kernelHomeApprovalMirrors.$inferSelect;
export type NewKernelHomeApprovalMirror =
	typeof kernelHomeApprovalMirrors.$inferInsert;
/**
 * Inbox-wake queue.
 *
 * Written by `notifyKernelChildComplete` when a child
 * tedi run reaches a terminal state. The owning KernelDO reads and acks these
 * rows inside its alarm handler, then injects a synthetic
 * "[System: N delegated task(s) completed]" parent turn.
 *
 * Safety invariants (enforced in code, not just here):
 *   - organization_id on the row MUST match the child run's org before write.
 *   - The KernelDO alarm handler verifies parent_conversation_id belongs to its
 *     own org before injecting the wake turn.
 */
export const kernelWakeQueue = sqliteTable(
	"kernel_wake_queue",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		/** Terminal status of the child run that triggered this wake entry. */
		childStatus: text("child_status").notNull(),
		/** ISO-8601 timestamp when this row was written. */
		queuedAt: text("queued_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		/** ISO-8601 timestamp when the KernelDO alarm acked this row. Null = pending. */
		ackedAt: text("acked_at"),
		/** Discriminates between "child_completed" and future wake kinds. */
		wakeKind: text("wake_kind").notNull().default("child_completed"),
	},
	(table) => [
		index("idx_kernel_wake_queue_org_acked").on(
			table.organizationId,
			table.ackedAt,
			table.queuedAt,
		),
		index("idx_kernel_wake_queue_conversation").on(
			table.organizationId,
			table.parentConversationId,
			table.ackedAt,
		),
	],
);

export type KernelWakeQueue = typeof kernelWakeQueue.$inferSelect;
export type NewKernelWakeQueue = typeof kernelWakeQueue.$inferInsert;
