/**
 * Append-only execution receipts for approval-gated actions.
 *
 * These records do not grant authority or execute effects. The canonical
 * decision remains `tedi_approval_requests`; observed execution receipts stay
 * separate and immutable.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { tediApprovalRequests } from "./approvals";
import { organizations } from "./organizations";

export interface ApprovalExecutionProviderReceiptRef {
	provider: string;
	ref: string;
}

export interface ApprovalExecutionError {
	code: string;
	message: string;
	retryable?: boolean;
}

export const APPROVAL_EXECUTION_OUTCOME_VALUES = [
	"succeeded",
	"failed",
] as const;
export const APPROVAL_BASELINE_FENCE_OUTCOME_VALUES = [
	"matched",
	"stale",
	"not_checked",
] as const;

export const tediApprovalExecutionReceipts = sqliteTable(
	"tedi_approval_execution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		approvalRequestId: text("approval_request_id")
			.notNull()
			.references(() => tediApprovalRequests.id, { onDelete: "cascade" }),
		idempotencyKey: text("idempotency_key").notNull(),
		canonicalInputHash: text("canonical_input_hash").notNull(),
		recordHash: text("record_hash").notNull(),
		baselineFenceOutcome: text("baseline_fence_outcome", {
			enum: APPROVAL_BASELINE_FENCE_OUTCOME_VALUES,
		}).notNull(),
		outcome: text("outcome", {
			enum: APPROVAL_EXECUTION_OUTCOME_VALUES,
		}).notNull(),
		observedResult: text("observed_result", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		observedError: text("observed_error", {
			mode: "json",
		}).$type<ApprovalExecutionError>(),
		providerReceiptRefs: text("provider_receipt_refs", { mode: "json" })
			.$type<ApprovalExecutionProviderReceiptRef[]>()
			.notNull(),
		executedAt: text("executed_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("uniq_approval_execution_receipt_idempotency").on(
			table.organizationId,
			table.approvalRequestId,
			table.idempotencyKey,
		),
		index("idx_approval_execution_receipts_request_executed").on(
			table.organizationId,
			table.approvalRequestId,
			table.executedAt,
		),
	],
);

export type TediApprovalExecutionReceipt =
	typeof tediApprovalExecutionReceipts.$inferSelect;
export type NewTediApprovalExecutionReceipt =
	typeof tediApprovalExecutionReceipts.$inferInsert;
