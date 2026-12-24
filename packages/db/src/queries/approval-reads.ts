import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { chunkForBoundParams } from "../utils/batch";
import { prefixedColumns } from "../utils/select";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead } from "../core-store/dialect";
import { and, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { osWorkspaceChildVisibleToPredicate } from "./os-workspaces/workspaces";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	type ApprovalStatus,
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../schema/approvals";

export interface ListApprovalRequestsOptions {
	orgId?: string;
	viewerUserId?: string;
	/**
	 * Only requests made in this workspace: the request names it, or its
	 * conversation belongs to it. The caller checks the workspace is visible.
	 */
	workspaceId?: string;
	id?: string;
	tediId?: string;
	status?: ApprovalStatus;
	clearableExpiredOnly?: boolean;
	actionType?: string;
	executionAttentionOnly?: boolean;
	limit?: number;
	offset?: number;
}

/**
 * List approval requests with optional filters and pagination
 */
export async function listApprovalRequests(
	db: DbClient,
	options: ListApprovalRequestsOptions,
): Promise<{ data: TediApprovalRequest[]; total: number }> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const { orgId, limit = 50, offset = 0 } = options;
	const now = new Date().toISOString();

	const conditions: ReturnType<typeof eq>[] = [];
	if (orgId) {
		conditions.push(eq(tediApprovalRequests.orgId, orgId));
	}

	if (options.id) {
		conditions.push(eq(tediApprovalRequests.id, options.id));
	}
	if (options.tediId) {
		conditions.push(eq(tediApprovalRequests.tediId, options.tediId));
	}
	const pastDue = and(
		eq(tediApprovalRequests.status, "pending"),
		lte(tediApprovalRequests.expiresAt, now),
	)!;
	if (options.clearableExpiredOnly) {
		conditions.push(pastDue);
	} else if (options.status === "pending") {
		conditions.push(
			eq(tediApprovalRequests.status, "pending"),
			gt(tediApprovalRequests.expiresAt, now),
		);
	} else if (options.status === "expired") {
		conditions.push(or(eq(tediApprovalRequests.status, "expired"), pastDue)!);
	} else if (options.status) {
		conditions.push(eq(tediApprovalRequests.status, options.status));
	}
	if (options.actionType) {
		conditions.push(eq(tediApprovalRequests.actionType, options.actionType));
	}
	if (options.executionAttentionOnly) {
		conditions.push(
			eq(tediApprovalRequests.status, "approved"),
			eq(tediApprovalRequests.actionType, "mcp.tool_call"),
			sql`${tediApprovalRequests.executionStatus} IN ('queued', 'running', 'failed')`,
			sql`${tediApprovalRequests.executionDismissedAt} IS NULL`,
			// A passed window can never run again; History keeps the row.
			gt(tediApprovalRequests.expiresAt, now),
		);
	}
	const conversationId = sql`COALESCE(${jsonRead(db, tediApprovalRequests.payload, ["homeConversationId"])}, ${jsonRead(db, tediApprovalRequests.payload, ["conversationId"])}, (SELECT conversation_id FROM kernel_runtime_runs WHERE organization_id = ${tediApprovalRequests.orgId} AND id = ${jsonRead(db, tediApprovalRequests.payload, ["homeRunId"])}))`;
	const workspaceId = sql`COALESCE(${jsonRead(db, tediApprovalRequests.payload, ["workspaceId"])}, (SELECT workspace_id FROM kernel_conversations WHERE organization_id = ${tediApprovalRequests.orgId} AND conversation_id = ${conversationId}))`;
	if (options.workspaceId) {
		if (!orgId) return { data: [], total: 0 };
		conditions.push(sql`${workspaceId} = ${options.workspaceId}`);
	}
	if (options.viewerUserId) {
		if (!orgId) return { data: [], total: 0 };
		const personId = options.viewerUserId;
		conditions.push(
			sql`(${jsonRead(db, tediApprovalRequests.payload, ["approverUserId"])} IS NULL OR ${jsonRead(db, tediApprovalRequests.payload, ["approverUserId"])} = ${personId})`,
			sql`(${tediApprovalRequests.actionType} = ${HOME_MACHINE_WRITE_ACTION} OR NOT EXISTS (SELECT 1 FROM tedis AS personal WHERE personal.id = ${tediApprovalRequests.tediId} AND personal.organization_id = ${tediApprovalRequests.orgId} AND personal.scope = 'personal' AND (personal.owner_user_id IS NULL OR personal.owner_user_id <> ${personId})))`,
			sql`(NOT EXISTS (SELECT 1 FROM kernel_conversation_grants AS grants WHERE grants.organization_id = ${tediApprovalRequests.orgId} AND grants.conversation_id = ${conversationId}) OR EXISTS (SELECT 1 FROM kernel_conversation_grants AS mine WHERE mine.organization_id = ${tediApprovalRequests.orgId} AND mine.conversation_id = ${conversationId} AND mine.grantee_descope_user_id = ${personId}))`,
			osWorkspaceChildVisibleToPredicate(db, orgId, workspaceId, {
				userIds: [personId],
			}),
		);
	}

	const whereClause = and(...conditions);

	const data = await db
		.select(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(whereClause)
		.orderBy(
			desc(tediApprovalRequests.createdAt),
			desc(tediApprovalRequests.id),
		)
		.limit(limit)
		.offset(offset);

	const total =
		offset === 0 && data.length < limit
			? data.length
			: await db.$count(tediApprovalRequests, whereClause);

	return {
		data: data.map((row) =>
			row.status === "pending" && row.expiresAt <= now
				? { ...row, status: "expired" }
				: row,
		),
		total,
	};
}

/**
 * Get a single approval request by ID
 */
export async function getApprovalRequestById(
	db: DbClient,
	id: string,
	orgId?: string,
): Promise<TediApprovalRequest | undefined> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const results = await db
		.select(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.id, id),
				orgId ? eq(tediApprovalRequests.orgId, orgId) : undefined,
			),
		);
	return results[0];
}

export async function getApprovalRequestsByIds(
	db: DbClient,
	p: { orgId: string; ids: string[] },
): Promise<TediApprovalRequest[]> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	if (coreStore(db) === "postgres") {
		return db
			.select(
				selectedStoredColumns(
					coreTable(db, d1TediApprovalRequests),
					approvalRequestStoredColumns,
				),
			)
			.from(tediApprovalRequests)
			.where(
				and(
					eq(tediApprovalRequests.orgId, p.orgId),
					anyIds(db, tediApprovalRequests.id, p.ids),
				),
			);
	}
	const rows: TediApprovalRequest[] = [];
	// Production statistics otherwise choose an organization-only scan for 50 IDs.
	for (const ids of chunkForBoundParams([...new Set(p.ids)], 50)) {
		rows.push(
			...(await db
				.select(prefixedColumns(tediApprovalRequests, "runtime_approval"))
				.from(
					sql`${tediApprovalRequests} INDEXED BY sqlite_autoindex_tedi_approval_requests_1`,
				)
				.where(
					and(
						eq(tediApprovalRequests.orgId, p.orgId),
						inArray(tediApprovalRequests.id, ids),
					),
				)),
		);
	}
	return rows;
}

/**
 * Pending approvals bound to a Home kernel run through `payload.homeRunId` —
 * e.g. the workstation-attach request minted beside a requires_approval run.
 * Read when the parent run cancels so its still-actionable rows can close.
 */
export async function listPendingApprovalRequestsForHomeRun(
	db: DbClient,
	input: { orgId: string; homeRunId: string },
): Promise<TediApprovalRequest[]> {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	return db
		.select(
			selectedStoredColumns(
				coreTable(db, d1TediApprovalRequests),
				approvalRequestStoredColumns,
			),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.orgId),
				eq(tediApprovalRequests.status, "pending"),
				sql`${jsonRead(db, tediApprovalRequests.payload, ["homeRunId"])} = ${input.homeRunId}`,
			),
		);
}

/** A standing machine decision applies only to its original owner and grant. */
export async function findHomeMachineWriteGrant(
	db: DbClient,
	input: {
		orgId: string;
		tediId: string;
		ownerId: string;
		grantKey: string;
		now: string;
	},
): Promise<TediApprovalRequest | undefined> {
	const approvals = coreTable(db, d1TediApprovalRequests);
	const [row] = await db
		.select()
		.from(approvals)
		.where(
			and(
				eq(approvals.orgId, input.orgId),
				eq(approvals.tediId, input.tediId),
				eq(approvals.actionType, HOME_MACHINE_WRITE_ACTION),
				eq(approvals.status, "approved"),
				eq(approvals.resolvedBy, `user:${input.ownerId}`),
				gt(approvals.expiresAt, input.now),
				sql`${jsonRead(db, approvals.payload, ["grantKey"])} = ${input.grantKey}`,
				sql`${jsonRead(db, approvals.payload, ["approvalScope"])} = 'grant'`,
			),
		)
		.orderBy(desc(approvals.createdAt))
		.limit(1);
	return row;
}
