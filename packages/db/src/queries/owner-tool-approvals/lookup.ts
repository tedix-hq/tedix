import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/pg-sql";
import { tediApprovalRequests, tedis } from "../../schema-pg/tables/tedis";
import {
	approvalRequestStoredColumns,
	type TediApprovalRequest,
} from "../../schema/approvals";
import { selectedStoredColumns } from "../work-items/factory-state";

/** The open request for this exact gateway call, so a retry never parks twice. */
export async function findPendingOwnerToolApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
): Promise<{ id: string } | undefined> {
	const [row] = await db
		.select({ id: tediApprovalRequests.id })
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, "pending"),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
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
	const [row] = await db
		.select(
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "mcp.tool_call"),
				eq(tediApprovalRequests.workItemId, input.workItemId),
				eq(tediApprovalRequests.status, "pending"),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["requestingAgent", "principalId"])} = ${input.principalId}`,
				sql`${jsonRead(tediApprovalRequests.payload, ["appSlug"])} = ${input.appSlug}`,
				sql`${jsonRead(tediApprovalRequests.payload, ["toolId"])} = ${input.toolId}`,
			),
		)
		// Unordered: retries keep one card.
		.limit(1);
	return row;
}

export async function findPersonalConnectionReadApproval(
	db: DbClient,
	input: { organizationId: string; fingerprint: string; now: string },
) {
	const [row] = await db
		.select({
			id: tediApprovalRequests.id,
			status: tediApprovalRequests.status,
			resolvedBy: tediApprovalRequests.resolvedBy,
		})
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.actionType, "connection.personal_read"),
				inArray(tediApprovalRequests.status, [
					"pending",
					"approved",
					"rejected",
				]),
				gt(tediApprovalRequests.expiresAt, input.now),
				isNull(tediApprovalRequests.consumedAt),
				sql`${jsonRead(tediApprovalRequests.payload, ["fingerprint"])} = ${input.fingerprint}`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row;
}

/** Bounded anchor lookup for the canonical approval queue's tedi foreign key. */
export async function getApprovalAnchor(
	db: DbClient,
	organizationId: string,
	approverUserId?: string | null,
): Promise<{ id: string } | undefined> {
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
