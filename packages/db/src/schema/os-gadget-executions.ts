import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { createdByKinds } from "./os-actor-kinds";

/**
 * True for every execution: `created_at` is text and never null, and no text
 * sorts before the empty string. It is the WHERE of
 * idx_os_gadget_executions_org_workspace_environment_latest and of the one
 * read that uses it, word for word. SQLite offers a partial index only to a
 * query that states the index's condition, so no other read of executions can
 * be planned onto it. The unary plus stops SQLite from taking this as the
 * start of a range.
 */
export const anyOsGadgetExecution = sql`+created_at >= ''`;

/**
 * Governed Gadget execution receipts. Every run — admitted or denied — records
 * the accountable actor, the pinned revision, the explicit capability set, the
 * policy decision, and (on completion) outputs, costs, and evidence refs.
 *
 * A governed run (caller supplied a tedi) DISPATCHES the skill the gadget's
 * manifest names through skill-runtime `/run`; the lineage columns pin the
 * dispatched run so the runtime — not the caller — settles the receipt.
 * Admission-only receipts (no `run_id`) keep the legacy caller-executor
 * contract and settle through the public complete verb.
 *
 * These rows are audit evidence, so `workspace_id` / `gadget_id` /
 * `revision_id` (and every lineage id) are deliberately plain text with no FK:
 * a receipt must survive the deletion of the gadget it ran against. Only the
 * organization cascade applies.
 */
export const osGadgetExecutions = sqliteTable(
	"os_gadget_executions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		/** Pinned `os_gadget_revisions.id`; null when admission was denied before any revision existed. */
		revisionId: text("revision_id"),
		/** Pinned per-gadget revision number matching `revision_id`. */
		revision: integer("revision"),
		status: text("status", {
			enum: [
				"denied",
				"queued",
				"awaiting_approval",
				"running",
				"paused",
				"completed",
				"failed",
				"canceled",
			],
		}).notNull(),
		/** JSON array: the explicit capability set granted at admission. */
		grantedCapabilities: text("granted_capabilities").notNull(),
		/** JSON: the admission decision — `{ allowed, reasons, decisions? }`. */
		policyDecision: text("policy_decision").notNull(),
		/** JSON: caller-supplied execution input; null when none was given. */
		input: text("input"),
		/** JSON: runtime-reported output recorded at settlement. */
		output: text("output"),
		/** Verified gzip JSON containing the original input and output strings. */
		bodyR2Key: text("body_r2_key"),
		bodyBytes: integer("body_bytes"),
		/** Trace call id and first-event ordering fields needed before pagination. */
		traceMetadata: text("trace_metadata"),
		workspaceOutputSha256: text("workspace_output_sha256"),
		error: text("error"),
		/** JSON: runtime-reported cost summary recorded at settlement. */
		costs: text("costs"),
		/** JSON array: artifact/evidence references recorded from runtime evidence. */
		evidenceRefs: text("evidence_refs"),
		/** Dispatched `skill_runs.id`; null while approval is still pending or on historical receipts. */
		runId: text("run_id"),
		/** Engine workflow instance backing the dispatched run. */
		workflowInstanceId: text("workflow_instance_id"),
		/** The tedi the governed run executes as; null only on historical receipts. */
		tediId: text("tedi_id"),
		/** Work Item admitted with the run, when the caller linked one. */
		workItemId: text("work_item_id"),
		/** Evidence/trace bundle reference recorded by runtime settlement. */
		traceBundleId: text("trace_bundle_id"),
		/** Billing reservation taken at dispatch admission. */
		billingReservationId: text("billing_reservation_id"),
		/** `tedi_approval_requests.id` parked on an awaiting_approval receipt. */
		approvalRequestId: text("approval_request_id"),
		/** Deploy environment that admitted the dispatch (dev rows share prod D1). */
		runtimeEnvironment: text("runtime_environment"),
		/** External-agent session that started the run, when one was attested. */
		agentSessionId: text("agent_session_id"),
		/** JSON OsDerivedAccessEnvelope captured from the admitted resource grants. */
		resourceAccessEnvelope: text("resource_access_envelope"),
		/** Mirror of the dispatched run's execution epoch at admission. */
		executionEpoch: integer("execution_epoch").notNull().default(0),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		completedAt: text("completed_at"),
	},
	(table) => [
		index("idx_os_gadget_executions_completed").on(table.completedAt),
		index("idx_os_gadget_executions_inline_bodies")
			.on(sql`coalesce(${table.completedAt}, ${table.createdAt})`)
			.where(
				sql`${table.bodyR2Key} IS NULL AND (${table.input} IS NOT NULL OR ${table.output} IS NOT NULL) AND ${table.status} IN ('completed', 'failed', 'canceled', 'denied')`,
			),
		index("idx_os_gadget_executions_run").on(
			table.organizationId,
			table.runId,
			table.runtimeEnvironment,
		),
		index("os_gadget_executions_org_workspace_environment_idx").on(
			table.organizationId,
			table.workspaceId,
			table.runtimeEnvironment,
		),
		// The stalled-work inventory reads a workspace's latest execution from
		// the end of this index: the latest completion, and the latest start
		// among executions not yet completed.
		index("idx_os_gadget_executions_org_workspace_environment_latest")
			.on(
				table.organizationId,
				table.workspaceId,
				table.runtimeEnvironment,
				table.completedAt,
				table.createdAt,
			)
			.where(anyOsGadgetExecution),
		index("os_gadget_executions_gadget_idx").on(
			table.gadgetId,
			table.createdAt,
		),
	],
);

export type OsGadgetExecutionRow = typeof osGadgetExecutions.$inferSelect;
export type NewOsGadgetExecutionRow = typeof osGadgetExecutions.$inferInsert;
