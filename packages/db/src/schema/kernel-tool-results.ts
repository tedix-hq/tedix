import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const kernelToolResults = sqliteTable(
	"kernel_tool_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		sourceKind: text("source_kind", {
			enum: ["direct_read", "approved_write"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		objectKey: text("object_key").notNull(),
		sha256: text("sha256").notNull(),
		byteSize: integer("byte_size").notNull(),
		contentType: text("content_type").notNull().default("application/json"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		evictedAt: text("evicted_at"),
		evictionReason: text("eviction_reason", {
			enum: ["expired", "count", "bytes", "conversation_deleted"],
		}),
	},
	(table) => [
		uniqueIndex("uniq_kernel_tool_results_object_key").on(table.objectKey),
		uniqueIndex("uniq_kernel_tool_results_source").on(
			table.organizationId,
			table.sourceKind,
			table.sourceId,
		),
		index("idx_kernel_tool_results_conversation_active").on(
			table.organizationId,
			table.conversationId,
			table.evictedAt,
			table.createdAt,
			table.id,
		),
		index("idx_kernel_tool_results_cleanup").on(
			table.evictedAt,
			table.expiresAt,
			table.id,
		),
		index("idx_kernel_tool_results_digest").on(
			table.organizationId,
			table.conversationId,
			table.sha256,
		),
		// The service rejects larger payloads before R2 I/O; keep the invariant
		// at the durable boundary as well.
		check(
			"chk_kernel_tool_result_byte_size",
			sql`${table.byteSize} >= 0 AND ${table.byteSize} <= 1048576`,
		),
	],
);
export type KernelToolResult = typeof kernelToolResults.$inferSelect;
export type NewKernelToolResult = typeof kernelToolResults.$inferInsert;
