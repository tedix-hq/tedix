import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { anyIds, jsonRead } from "../core-store/pg-sql";
import { and, desc, eq, gt, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { osWorkspaceChildVisibleToPredicate } from "./os-workspaces/workspaces";
import { selectedStoredColumns } from "./work-items/factory-state";
import { tediApprovalRequests } from "../schema-pg/tables/tedis";
import {
	type ApprovalStatus,
	type TediApprovalRequest,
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
	/** Only answered requests; `decisions` without the automatic ones. */
	history?: "all" | "decisions" | "automatic";
	search?: string;
	/** Who is searching: a machine write's inputs match only for its owner. */
	searcherUserId?: string;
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
	// Filter before pagination so automatic calls cannot hide every human decision.
	if (options.history) {
		conditions.push(
			or(sql`${tediApprovalRequests.status} <> 'pending'`, pastDue)!,
		);
		const automatic = sql`(${tediApprovalRequests.status} = 'approved' AND
			(${tediApprovalRequests.resolvedBy} IS NOT DISTINCT FROM 'policy' OR
			 COALESCE(${tediApprovalRequests.resolution}, '') ~* '^auto-approved by rule\\y'))`;
		if (options.history === "automatic") conditions.push(automatic);
		if (options.history === "decisions") conditions.push(sql`NOT ${automatic}`);
	}
	// Only inputs every viewer of the list may read: never results or errors.
	for (const term of options.search?.split(/\s+/).filter(Boolean).slice(0, 8) ??
		[]) {
		const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
		const inPayload = (key: string) =>
			sql`${jsonRead(tediApprovalRequests.payload, [key])} ILIKE ${pattern}`;
		conditions.push(
			or(
				sql`${tediApprovalRequests.description} ILIKE ${pattern}`,
				and(
					sql`(${tediApprovalRequests.actionType} <> ${HOME_MACHINE_WRITE_ACTION} OR ${jsonRead(tediApprovalRequests.payload, ["approverUserId"])} = ${options.searcherUserId ?? null})`,
					or(...["appSlug", "toolName", "toolId", "args"].map(inPayload)),
				),
			)!,
		);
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
	const conversationId = sql`COALESCE(${jsonRead(tediApprovalRequests.payload, ["homeConversationId"])}, ${jsonRead(tediApprovalRequests.payload, ["conversationId"])}, (SELECT conversation_id FROM kernel_runtime_runs WHERE organization_id = ${tediApprovalRequests.orgId} AND id = ${jsonRead(tediApprovalRequests.payload, ["homeRunId"])}))`;
	const workspaceId = sql`COALESCE(${jsonRead(tediApprovalRequests.payload, ["workspaceId"])}, (SELECT workspace_id FROM kernel_conversations WHERE organization_id = ${tediApprovalRequests.orgId} AND conversation_id = ${conversationId}))`;
	if (options.workspaceId) {
		if (!orgId) return { data: [], total: 0 };
		conditions.push(sql`${workspaceId} = ${options.workspaceId}`);
	}
	if (options.viewerUserId) {
		if (!orgId) return { data: [], total: 0 };
		const personId = options.viewerUserId;
		conditions.push(
			sql`(${jsonRead(tediApprovalRequests.payload, ["approverUserId"])} IS NULL OR ${jsonRead(tediApprovalRequests.payload, ["approverUserId"])} = ${personId})`,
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
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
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
	const results = await db
		.select(
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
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
	return db
		.select(
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
		)
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, p.orgId),
				anyIds(tediApprovalRequests.id, p.ids),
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
	const [row] = await db
		.select()
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.orgId, input.orgId),
				eq(tediApprovalRequests.tediId, input.tediId),
				eq(tediApprovalRequests.actionType, HOME_MACHINE_WRITE_ACTION),
				eq(tediApprovalRequests.status, "approved"),
				eq(tediApprovalRequests.resolvedBy, `user:${input.ownerId}`),
				gt(tediApprovalRequests.expiresAt, input.now),
				sql`${jsonRead(tediApprovalRequests.payload, ["grantKey"])} = ${input.grantKey}`,
				sql`${jsonRead(tediApprovalRequests.payload, ["approvalScope"])} = 'grant'`,
			),
		)
		.orderBy(desc(tediApprovalRequests.createdAt))
		.limit(1);
	return row;
}
