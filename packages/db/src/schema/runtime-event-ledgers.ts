import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql, type SQLWrapper } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import {
	TEDI_RUNTIME_BACKEND_VALUES,
	TEDI_RUNTIME_EVENT_KIND_VALUES,
} from "./cognitive-runtime-enums";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS = 14;

function kernelReplyTimestamp(createdAt: SQLWrapper) {
	// SQLite accepts volatile date inputs such as 'now'. Index only stored dates.
	return sql`CASE WHEN ${createdAt} GLOB '*[0-9]*' THEN julianday(${createdAt}) END`;
}

function isD1KernelAssistantReply(kind: SQLWrapper, payload: SQLWrapper) {
	return sql`${kind} = 'message.completed' AND CASE WHEN json_valid(${payload}) THEN
		json_extract(${payload}, '$.role') = 'assistant'
		AND json_type(${payload}, '$.content') = 'text'
		AND trim(json_extract(${payload}, '$.content'), char(32, 9, 10, 13)) <> ''
	END`;
}

export const tediRuntimeEvents = sqliteTable(
	"tedi_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		kind: text("kind", { enum: TEDI_RUNTIME_EVENT_KIND_VALUES }).notNull(),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		toolCallId: text("tool_call_id"),
		approvalRequestId: text("approval_request_id"),
		artifactId: text("artifact_id"),
		sequence: integer("sequence"),
		delta: text("delta"),
		payload: text("payload", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		}).notNull(),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata: text("runtime_metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		// Monotonic recovery marker, maintained by migration-installed triggers.
		terminalSeen: integer("terminal_seen").notNull().default(0),
	},
	(table) => [
		index("idx_tedi_runtime_events_unfinished").on(
			table.terminalSeen,
			table.kind,
			table.createdAt,
		),
		index("idx_tedi_runtime_events_org_unfinished").on(
			table.organizationId,
			table.terminalSeen,
			table.kind,
			table.createdAt,
		),
		// Standalone created_at index for global retention sweeps
		// (`WHERE created_at < cutoff` — no tedi/org prefix). Every existing index
		// leads with tedi_id/organization_id, so created_at is non-leading and a
		// retention scan could not seek on it. Mirrors the analytics tables'
		// idx_*_created retention indexes.
		index("idx_tedi_runtime_events_created").on(table.createdAt),
		// The orphan-run sweep seeks `run.started` rows in a time window across
		// every tedi; over idx_tedi_runtime_events_created it read seven days of
		// all event kinds (127k rows per 2-minute tick on 23 Oct 2026).
		index("idx_tedi_runtime_events_global_kind_created").on(
			table.kind,
			table.createdAt,
		),
		index("idx_tedi_runtime_events_tedi_created").on(
			table.tediId,
			table.createdAt,
		),
		index("idx_tedi_runtime_events_conversation_created").on(
			table.tediId,
			table.conversationId,
			table.createdAt,
		),
		// Seek directly to a conversation's events of one kind in cursor order.
		index("idx_tedi_runtime_events_conversation_kind_cursor").on(
			table.tediId,
			table.conversationId,
			table.kind,
			table.createdAt,
			table.id,
		),
		// Covering index for the hottest D1 query on the platform:
		// `WHERE tedi_id=? AND run_id=? ORDER BY created_at DESC LIMIT ?`.
		// Without created_at in the key, SQLite preferred
		// idx_tedi_runtime_events_tedi_created (it satisfies the ORDER BY) and
		// scanned run_id — a full-table read per call that dominated D1 reads and
		// caused "D1 DB is overloaded" bursts.
		index("idx_tedi_runtime_events_run_created").on(
			table.tediId,
			table.runId,
			table.createdAt,
		),
		// Correlated run-state checks (orphan recovery, terminal detection, and
		// durable-success recovery) constrain both run_id and kind. Without kind
		// after the run key, SQLite can choose the tedi/kind index and rescan a
		// tedi's complete event history once per orphan candidate.
		index("idx_tedi_runtime_events_run_kind_created").on(
			table.tediId,
			table.runId,
			table.kind,
			table.createdAt,
		),
		index("idx_tedi_runtime_events_org_run_kind_cursor").on(
			table.organizationId,
			table.tediId,
			table.runId,
			table.kind,
			table.createdAt,
			table.id,
		),
		index("idx_tedi_runtime_events_kind_created").on(
			table.tediId,
			table.kind,
			table.createdAt,
		),
		index("idx_tedi_runtime_events_trace")
			.on(table.traceId, table.createdAt)
			.where(sql`trace_id is not null`),
	],
);

export const kernelRuntimeEvents = sqliteTable(
	"kernel_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		kind: text("kind", { enum: TEDI_RUNTIME_EVENT_KIND_VALUES }).notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		messageId: text("message_id"),
		causeEventId: text("cause_event_id"),
		delegatedTediId: text("delegated_tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		childRunId: text("child_run_id"),
		sequence: integer("sequence"),
		delta: text("delta"),
		payload: text("payload", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		})
			.notNull()
			.default("custom"),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata: text("runtime_metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		assistantReplyJulian: real("assistant_reply_julian").generatedAlwaysAs(
			sql`CASE WHEN ${isD1KernelAssistantReply(sql`"kind"`, sql`"payload"`)}
				THEN ${kernelReplyTimestamp(sql`"created_at"`)} END`,
			{ mode: "virtual" },
		),
	},
	(table) => [
		// Standalone created_at index for global retention sweeps (see the
		// tedi_runtime_events counterpart). The org_created index below leads with
		// organization_id, so it cannot serve a global `WHERE created_at < cutoff`.
		index("idx_kernel_runtime_events_created").on(table.createdAt),
		index("idx_kernel_runtime_events_org_created").on(
			table.organizationId,
			table.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_created").on(
			table.organizationId,
			table.conversationId,
			table.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_run_created").on(
			table.organizationId,
			table.conversationId,
			table.runId,
			table.createdAt,
			table.id,
		),
		// Cover the active Home SSE cursor read:
		// WHERE organization_id=? AND run_id=? ORDER BY created_at,id LIMIT/OFFSET.
		index("idx_kernel_runtime_events_run_created").on(
			table.organizationId,
			table.runId,
			table.createdAt,
			table.id,
		),
		index("idx_kernel_runtime_events_run_created_reply")
			.on(
				table.organizationId,
				table.runId,
				table.conversationId,
				table.messageId,
				table.createdAt,
				table.id,
			)
			.where(sql`${table.kind} = 'message.completed'`),
		index("idx_kernel_runtime_events_assistant_reply_time")
			.on(
				table.organizationId,
				table.runId,
				table.conversationId,
				table.messageId,
				kernelReplyTimestamp(table.createdAt),
				table.createdAt,
				table.id,
			)
			.where(isD1KernelAssistantReply(table.kind, table.payload)),
		index("idx_kernel_runtime_events_assistant_reply_lookup")
			.on(
				table.organizationId,
				table.runId,
				table.conversationId,
				table.messageId,
				table.assistantReplyJulian,
				table.createdAt,
				table.id,
			)
			.where(sql`${table.assistantReplyJulian} IS NOT NULL`),
		index("idx_kernel_runtime_events_delegated_tedi").on(table.delegatedTediId),
	],
);
export type TediRuntimeEvent = typeof tediRuntimeEvents.$inferSelect;
export type NewTediRuntimeEvent = typeof tediRuntimeEvents.$inferInsert;
export type KernelRuntimeEvent = typeof kernelRuntimeEvents.$inferSelect;
export type NewKernelRuntimeEvent = typeof kernelRuntimeEvents.$inferInsert;
