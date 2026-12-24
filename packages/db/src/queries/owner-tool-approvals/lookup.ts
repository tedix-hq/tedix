import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import {
	approvalRequestStoredColumns,
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
} from "../../schema/approvals";
import { tedis as d1Tedis } from "../../schema/tedis";
import { selectedStoredColumns } from "../work-items/factory-state";

/** The open request for this exact gateway call, so a retry never parks twice. */
export async function findPendingOwnerToolApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
): Promise<{ id: string } | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row;
}

/**
 * The open request an agent parked for this tool on this Work, from
 * any of its Attempts or with any arguments. A retry returns it instead of
 * opening another card.
 */
export async function findPendingAgentToolApproval(
	db: DbClient,
	input: {
		organizationId: string;
		workItemId: string;
		principalId: string;
		appSlug: string;
		toolId: string;
		now: string;
	},
): Promise<TediApprovalRequest | undefined> {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		)
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "mcp.tool_call"),
				eq(table.workItemId, input.workItemId),
				eq(table.status, "pending"),
				gt(table.expiresAt, input.now),
				sql`${jsonRead(db, table.payload, ["requestingAgent", "principalId"])} = ${input.principalId}`,
				sql`${jsonRead(db, table.payload, ["appSlug"])} = ${input.appSlug}`,
				sql`${jsonRead(db, table.payload, ["toolId"])} = ${input.toolId}`,
			),
		)
		// No ORDER BY: sorting on created_at steers D1 to the org+status index
		// and every pending request of the organization. Retries keep one card.
		.limit(1);
	return row;
}

export async function findPersonalConnectionReadApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select({
			id: table.id,
			status: table.status,
			resolvedBy: table.resolvedBy,
		})
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.actionType, "connection.personal_read"),
				inArray(table.status, ["pending", "approved", "rejected"]),
				gt(table.expiresAt, input.now),
				isNull(table.consumedAt),
				sql`${jsonRead(db, table.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(table.createdAt))
		.limit(1);
	return row;
}

/** Bounded anchor lookup for the canonical approval queue's tedi foreign key. */
export async function getApprovalAnchor(
	db: DbClient,
	organizationId: string,
	approverUserId?: string | null,
): Promise<{ id: string } | undefined> {
	const tedis = coreTable(db, d1Tedis);
	const [row] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				isNull(tedis.retiredAt),
				approverUserId === null
					? eq(tedis.scope, "organization")
					: approverUserId
						? or(
								eq(tedis.scope, "organization"),
								and(
									eq(tedis.scope, "personal"),
									eq(tedis.ownerUserId, approverUserId),
								),
							)
						: undefined,
			),
		)
		.limit(1);
	return row;
}
