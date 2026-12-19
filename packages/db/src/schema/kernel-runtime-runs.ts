import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { getColumns, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
	TEDI_RUN_STATUS_VALUES,
	TEDI_RUNTIME_BACKEND_VALUES,
	TEDI_RUNTIME_EVENT_KIND_VALUES,
} from "./cognitive-runtime-enums";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const kernelRuntimeRuns = sqliteTable(
	"kernel_runtime_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		conversationId: text("conversation_id").notNull(),
		status: text("status", { enum: TEDI_RUN_STATUS_VALUES })
			.notNull()
			.default("queued"),
		inputMessageId: text("input_message_id"),
		outputMessageId: text("output_message_id"),
		delegatedTediId: text("delegated_tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		childRunId: text("child_run_id"),
		childConversationId: text("child_conversation_id"),
		progressValue: integer("progress_value"),
		progressLabel: text("progress_label"),
		progressDetail: text("progress_detail"),
		latestEventKind: text("latest_event_kind", {
			enum: TEDI_RUNTIME_EVENT_KIND_VALUES,
		}),
		latestEventAt: text("latest_event_at"),
		preview: text("preview"),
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
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		workItemId: text("work_item_id").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.workItemId') END`,
			{ mode: "virtual" },
		),
		targetTediId: text("target_tedi_id").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.homeDelegation.workOrder.targetTediId') END`,
			{ mode: "virtual" },
		),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		/**
		 * The OS output revision this run saved, copied from
		 * `metadata.kernelOutputReceipt` so the authoring-run lookup is an index
		 * hit instead of a JSON scan of every run in the org.
		 */
		outputRevisionId: text("output_revision_id"),
		/** Set once the run reads a sensitive source; cleared only by an owner or admin. */
		sensitiveDataLatch: text("sensitive_data_latch", {
			mode: "json",
		}).$type<SensitiveDataLatch>(),
	},
	(table) => [
		index("idx_kernel_runtime_runs_work_item").on(
			table.organizationId,
			table.workItemId,
			table.updatedAt,
		),
		index("idx_kernel_runtime_runs_target_tedi").on(
			table.organizationId,
			table.status,
			table.targetTediId,
			table.updatedAt,
		),
		index("idx_kernel_runtime_runs_conversation_updated").on(
			table.organizationId,
			table.conversationId,
			table.updatedAt,
		),
		index("idx_kernel_runtime_runs_status_updated").on(
			table.organizationId,
			table.status,
			table.updatedAt,
		),
		// The cross-org quiet sweep compares mixed ISO and CURRENT_TIMESTAMP text.
		index("idx_kernel_runtime_runs_quiet_delegated")
			.on(table.status, sql`datetime(${table.updatedAt})`)
			.where(
				sql`${table.delegatedTediId} IS NOT NULL AND ${table.childRunId} IS NOT NULL`,
			),
		index("idx_kernel_runtime_runs_child").on(
			table.delegatedTediId,
			table.childRunId,
		),
		// findDirectKernelParentRun has no delegated tedi; without this it walked
		// the org's status index (~7.9k rows, ~21 ms per call, 2026-10-12).
		index("idx_kernel_runtime_runs_org_child").on(
			table.organizationId,
			table.childRunId,
		),
		index("idx_kernel_runtime_runs_org_output_revision").on(
			table.organizationId,
			table.outputRevisionId,
		),
		// Newest runs of a tenant (parent lookup for a terminal child event)
		// without sorting every run of the tenant.
		index("idx_kernel_runtime_runs_org_updated").on(
			table.organizationId,
			table.updatedAt,
		),
	],
);
/**
 * The columns a kernel run row is read and returned with. Generated columns exist for
 * WHERE, ORDER BY and indexes only: select and `returning()` through this, never
 * the whole table, so they do not reach a caller or an API response.
 */
export const {
	workItemId: _workItemId,
	targetTediId: _targetTediId,
	...kernelRuntimeRunStoredColumns
} = getColumns(kernelRuntimeRuns);

export type KernelRuntimeRun = Omit<
	typeof kernelRuntimeRuns.$inferSelect,
	"workItemId" | "targetTediId"
>;
export type NewKernelRuntimeRun = typeof kernelRuntimeRuns.$inferInsert;
