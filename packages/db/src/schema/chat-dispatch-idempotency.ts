import { sql } from "drizzle-orm";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Idempotency-key to backend runId mapping for async chat dispatch.
 *
 * Written by the tedi `/chat/enqueue` bridge when a Tedix OS-minted
 * idempotencyKey is forwarded to the runtime backend's fire-and-forget enqueue
 * path.
 * Patched (run_id filled) by `cognitive-event-ingest` when the first
 * runtime event arrives for the conversation post-enqueue, so the Tedix OS can
 * later join its optimistic-turn key (idempotencyKey) to the canonical
 * ledger runId.
 *
 * No FK on tediId — keeps the writer hot path single-statement and
 * survives FK pruning races during onboarding/repair.
 */
export const chatDispatchIdempotency = sqliteTable(
	"chat_dispatch_idempotency",
	{
		idempotencyKey: text("idempotency_key").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id"),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		status: text("status").notNull().default("queued"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		mappedAt: text("mapped_at"),
	},
	(table) => [
		index("idx_chat_dispatch_idem_tedi_convo").on(
			table.tediId,
			table.conversationId,
			table.createdAt,
		),
		index("idx_chat_dispatch_idem_run").on(table.tediId, table.runId),
		index("idx_chat_dispatch_idem_created").on(table.createdAt),
	],
);

export type ChatDispatchIdempotency =
	typeof chatDispatchIdempotency.$inferSelect;
export type NewChatDispatchIdempotency =
	typeof chatDispatchIdempotency.$inferInsert;
