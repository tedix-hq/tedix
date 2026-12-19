import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { tediApprovalRequests } from "../schema/approvals";
import { kernelHomeApprovalMirrors } from "../schema/kernel-child-run-coordination";

export type ActiveKernelApprovalMirror = Pick<
	typeof kernelHomeApprovalMirrors.$inferSelect,
	| "id"
	| "parentConversationId"
	| "childRunId"
	| "approvalRequestId"
	| "delegatedTediId"
	| "status"
	| "blockedAt"
	| "escalateAt"
	| "escalatedAt"
>;

export async function createKernelApprovalMirror(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		parentConversationId: string;
		childRunId: string;
		approvalRequestId: string;
		delegatedTediId?: string | null;
		blockedAt: string;
		escalateAt: number;
	},
): Promise<void> {
	const table = coreTable(db, kernelHomeApprovalMirrors);
	const approvals = coreTable(db, tediApprovalRequests);
	await db
		.insert(table)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					organizationId: approvals.orgId,
					parentConversationId: sql<string>`${input.parentConversationId}`.as(
						"parent_conversation_id",
					),
					childRunId: sql<string>`${input.childRunId}`.as("child_run_id"),
					approvalRequestId: sql<string>`${approvals.id}`.as(
						"approval_request_id",
					),
					delegatedTediId: sql<
						string | null
					>`${input.delegatedTediId ?? null}`.as("delegated_tedi_id"),
					status: sql<"pending">`'pending'`.as("status"),
					blockedAt: sql<string>`${input.blockedAt}`.as("blocked_at"),
					escalateAt: sql<number>`${input.escalateAt}`.as("escalate_at"),
					escalatedAt: sql<null>`NULL`.as("escalated_at"),
					clearedAt: sql<null>`NULL`.as("cleared_at"),
					createdAt: sql<string>`${input.blockedAt}`.as("created_at"),
					updatedAt: sql<string>`${input.blockedAt}`.as("updated_at"),
				})
				.from(approvals)
				.where(
					and(
						eq(approvals.id, input.approvalRequestId),
						eq(approvals.orgId, input.organizationId),
						eq(approvals.status, "pending"),
					),
				),
		)
		.onConflictDoNothing({ target: table.id });
}

/** A mirror row this call — and only this call — moved to `escalated`. */
export interface EscalatedKernelApprovalMirror {
	id: string;
	approvalRequestId: string;
}

/**
 * Move pending mirror rows to `escalated` and report which rows THIS call moved.
 *
 * The `status = 'pending' AND cleared_at IS NULL` predicate is already a CAS, so
 * `returning()` turns it into an exactly-once latch: a re-armed alarm, a second
 * DO activation, or a retry after a partial failure re-runs the update, matches
 * nothing, and returns `[]`. Callers that page a human off this result therefore
 * cannot double-notify. `approvalRequestId` is returned alongside the row id
 * because the mirror id is a `parentConversationId:childRunId:approvalRequestId`
 * join whose first segment itself contains colons (`home:main`) — it is not
 * safely parseable.
 */
export async function escalateKernelApprovalMirrors(
	db: DbClient,
	input: { organizationId: string; ids: string[]; escalatedAt: string },
): Promise<EscalatedKernelApprovalMirror[]> {
	const table = coreTable(db, kernelHomeApprovalMirrors);
	// Production D1 can choose a table scan for a multi-ID predicate.
	const [first, ...rest] = [...new Set(input.ids)].map((id) =>
		db
			.update(table)
			.set({
				status: "escalated",
				escalatedAt: input.escalatedAt,
				updatedAt: input.escalatedAt,
			})
			.where(
				and(
					eq(table.organizationId, input.organizationId),
					eq(table.id, id),
					eq(table.status, "pending"),
					isNull(table.clearedAt),
				),
			)
			.returning({
				id: table.id,
				approvalRequestId: table.approvalRequestId,
			}),
	);
	return first ? (await db.batch([first, ...rest])).flat() : [];
}

export async function clearKernelApprovalMirrors(
	db: DbClient,
	input: {
		organizationId: string;
		parentConversationId: string;
		childRunId: string;
		approvalRequestId?: string | null;
		clearedAt: string;
	},
): Promise<void> {
	const table = coreTable(db, kernelHomeApprovalMirrors);
	await db
		.update(table)
		.set({ clearedAt: input.clearedAt, updatedAt: input.clearedAt })
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.parentConversationId, input.parentConversationId),
				eq(table.childRunId, input.childRunId),
				...(input.approvalRequestId
					? [eq(table.approvalRequestId, input.approvalRequestId)]
					: []),
				isNull(table.clearedAt),
			),
		);
}

export async function listActiveKernelApprovalMirrors(
	db: DbClient,
	input: {
		organizationId: string;
		parentConversationId: string;
		limit?: number;
	},
): Promise<ActiveKernelApprovalMirror[]> {
	return db.query.kernelHomeApprovalMirrors.findMany({
		columns: {
			id: true,
			parentConversationId: true,
			childRunId: true,
			approvalRequestId: true,
			delegatedTediId: true,
			status: true,
			blockedAt: true,
			escalateAt: true,
			escalatedAt: true,
		},
		where: {
			organizationId: input.organizationId,
			parentConversationId: input.parentConversationId,
			clearedAt: { isNull: true },
			approvalRequest: {
				orgId: input.organizationId,
				status: "pending",
			},
		},
		orderBy: { blockedAt: "asc" },
		limit: input.limit ?? 100,
	});
}
