import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, desc, eq, getColumns, inArray, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	type WorkApprovalProposal,
	type WorkApprovalProposalStatus,
} from "../../schema/work-approvals";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { prefixedColumns } from "../../utils/select";
import { normalizeWorkItemRow } from "./normalization";
import { excludeWorkItemProject } from "./project-access";

// The ledger records decisions. Closing or revising Work does not create one.
export function effectiveApprovalStatus(db: DbQueryClient, observedAt: string) {
	const p = coreTable(db, d1WorkApprovalProposals);
	const w = coreTable(db, d1WorkItems);
	return sql<WorkApprovalProposalStatus>`CASE
		WHEN ${p.status} <> 'pending' THEN ${p.status}
		WHEN ${p.expiresAt} <= ${observedAt} THEN 'expired'
		WHEN ${w.disposition} IN ('completed','cancelled') OR ${p.workItemVersion} <> ${w.version} THEN 'cancelled'
		ELSE 'pending' END`;
}

export interface PendingTediWorkApproval {
	id: string;
	orgId: string;
	workItemId: string;
	workItemVersion: number;
	workItemTitle: string;
	action?: string;
	authorityKey: string;
	proposal: Record<string, JsonValue>;
	requesterType: "user" | "tedi" | "external_agent" | "system";
	requesterId: string;
	approverId: string;
	rationale: string;
	expiresAt: string;
	version: number;
}

/** Pending tedi-addressed admission decisions that need an agent wake. */
export async function listPendingTediWorkApprovals(
	db: DbQueryClient,
	input: { observedAt: string; limit?: number; dueIds?: string[] },
): Promise<PendingTediWorkApproval[]> {
	const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workItems = coreTable(db, d1WorkItems);
	return db
		.select({
			id: workApprovalProposals.id,
			orgId: workApprovalProposals.orgId,
			workItemId: workApprovalProposals.workItemId,
			workItemVersion: workApprovalProposals.workItemVersion,
			workItemTitle: workItems.title,
			action: workApprovalProposals.action,
			authorityKey: workApprovalProposals.authorityKey,
			proposal: workApprovalProposals.proposal,
			requesterType: workApprovalProposals.requesterType,
			requesterId: workApprovalProposals.requesterId,
			approverId: workApprovalProposals.approverId,
			rationale: workApprovalProposals.rationale,
			expiresAt: sql<string>`${workApprovalProposals.expiresAt}`.as(
				"approval_expires_at",
			),
			version: workApprovalProposals.version,
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workApprovalProposals.workItemId),
				eq(workItems.orgId, workApprovalProposals.orgId),
			),
		)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				input.dueIds
					? anyIds(db, workApprovalProposals.id, input.dueIds)
					: undefined,
				eq(workApprovalProposals.status, "pending"),
				eq(workApprovalProposals.approverType, "tedi"),
				sql`${workItems.disposition} NOT IN ('completed','cancelled')`,
				eq(workApprovalProposals.workItemVersion, workItems.version),
				sql`${workApprovalProposals.expiresAt}>${input.observedAt}`,
			),
		)
		.orderBy(desc(workApprovalProposals.createdAt))
		.limit(limit);
}

export async function getWorkApprovalProposal(
	db: DbQueryClient,
	p: { orgId: string; proposalId: string },
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return (
		(
			await db
				.select({
					...getColumns(workApprovalProposals),
				})
				.from(workApprovalProposals)
				.where(
					and(
						eq(workApprovalProposals.orgId, p.orgId),
						eq(workApprovalProposals.id, p.proposalId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/** Task memory needs state only, with the same newest-100 window per Work. */
export async function listTaskMemoryApprovals(
	db: DbQueryClient,
	p: { orgId: string; references: string[]; observedAt: string },
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workItems = coreTable(db, d1WorkItems);
	const columns = {
		id: sql`${workApprovalProposals.id}`
			.mapWith(workApprovalProposals.id)
			.as("memory_approval_id"),
		workItemId: sql`${workApprovalProposals.workItemId}`
			.mapWith(workApprovalProposals.workItemId)
			.as("memory_approval_workItemId"),
		action: sql`${workApprovalProposals.action}`
			.mapWith(workApprovalProposals.action)
			.as("memory_approval_action"),
		expiresAt: sql`${workApprovalProposals.expiresAt}`
			.mapWith(workApprovalProposals.expiresAt)
			.as("memory_approval_expiresAt"),
		effectiveStatus: effectiveApprovalStatus(db, p.observedAt).as(
			"effective_status",
		),
	};
	const result: Array<{
		id: string;
		workItemId: string;
		action: string;
		expiresAt: string;
		effectiveStatus: string;
		rank: number;
		linked: boolean;
	}> = [];
	for (const ids of chunkForBoundParams([...new Set(p.references)], 50)) {
		const ranked = db.$with("task_memory_approvals").as(
			db
				.select({
					...columns,
					rank: sql<number>`row_number() OVER (PARTITION BY ${workApprovalProposals.workItemId} ORDER BY ${workApprovalProposals.createdAt} DESC, ${workApprovalProposals.id} DESC)`.as(
						"approval_rank",
					),
				})
				.from(workApprovalProposals)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workApprovalProposals.orgId),
						eq(workItems.id, workApprovalProposals.workItemId),
					),
				)
				.where(
					and(
						eq(workApprovalProposals.orgId, p.orgId),
						anyIds(db, workApprovalProposals.workItemId, ids),
					),
				),
		);
		const linked = await db
			.with(ranked)
			.select()
			.from(ranked)
			.where(sql`${ranked.rank}<=100`)
			.orderBy(ranked.workItemId, ranked.rank);
		// Production statistics otherwise choose a tenant-wide scan for 50 IDs.
		const direct = await db
			.select(columns)
			.from(
				coreStore(db) === "postgres"
					? workApprovalProposals
					: sql`${workApprovalProposals} INDEXED BY sqlite_autoindex_work_approval_proposals_1`,
			)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workApprovalProposals.orgId),
					eq(workItems.id, workApprovalProposals.workItemId),
				),
			)
			.where(
				and(
					eq(workApprovalProposals.orgId, p.orgId),
					anyIds(db, workApprovalProposals.id, ids),
				),
			);
		result.push(
			...linked.map((row) => ({ ...row, linked: true })),
			...direct.map((row) => ({ ...row, rank: 0, linked: false })),
		);
	}
	return result;
}

export async function listWorkApprovalInbox(
	db: DbQueryClient,
	p: {
		orgId: string;
		proposalId?: string;
		statuses?: Array<
			"pending" | "approved" | "rejected" | "cancelled" | "expired"
		>;
		workItemId?: string;
		projectId?: string;
		authorityKey?: string;
		/** Restrict to proposals this principal decides, requested, or either. */
		party?: {
			type: "user" | "tedi";
			id: string;
			role: "approver" | "requester" | "any";
		};
		cursor?: { at: string; id: string };
		limit?: number;
		observedAt: string;
	},
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const workItems = coreTable(db, d1WorkItems);
	const asApprover = p.party
		? and(
				eq(workApprovalProposals.approverType, p.party.type),
				eq(workApprovalProposals.approverId, p.party.id),
			)
		: undefined;
	const asRequester = p.party
		? and(
				eq(workApprovalProposals.requesterType, p.party.type),
				eq(workApprovalProposals.requesterId, p.party.id),
			)
		: undefined;
	const partyFilter =
		p.party?.role === "approver"
			? asApprover
			: p.party?.role === "requester"
				? asRequester
				: p.party
					? or(asApprover, asRequester)
					: undefined;
	const effective = effectiveApprovalStatus(db, p.observedAt);
	const limit = Math.min(p.limit ?? 50, 200);
	const rows = await db
		.select({
			proposal: prefixedColumns(
				workApprovalProposals,
				"work_approval_proposal",
			),
			effectiveStatus: effective.as("effective_status"),
			decision: prefixedColumns(
				workApprovalDecisions,
				"work_approval_decision",
			),
			workItem: prefixedColumns(workItems, "work_approval_item"),
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workApprovalProposals.orgId),
				eq(workItems.id, workApprovalProposals.workItemId),
			),
		)
		.leftJoin(
			workApprovalDecisions,
			eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
		)
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				p.proposalId ? eq(workApprovalProposals.id, p.proposalId) : undefined,
				// bound-params: statuses is a closed four-value approval-status enum
				p.statuses?.length ? inArray(effective, p.statuses) : undefined,
				p.workItemId
					? eq(workApprovalProposals.workItemId, p.workItemId)
					: undefined,
				p.projectId ? eq(workItems.projectId, p.projectId) : undefined,
				p.authorityKey
					? eq(workApprovalProposals.authorityKey, p.authorityKey)
					: undefined,
				partyFilter,
				p.cursor
					? sql`(${workApprovalProposals.createdAt}<${p.cursor.at} OR (${workApprovalProposals.createdAt}=${p.cursor.at} AND ${workApprovalProposals.id}<${p.cursor.id}))`
					: undefined,
			),
		)
		.orderBy(
			desc(workApprovalProposals.createdAt),
			desc(workApprovalProposals.id),
		)
		.limit(limit + 1);
	const hasMore = rows.length > limit;
	// The joined Work Item crosses the DB boundary like every other work-item
	// read: older accepted rows carry the retired `claims[]`
	// acceptance-contract shape, which the strict read contract rejects.
	const data = rows.slice(0, limit).map((row) => ({
		...row,
		workItem: normalizeWorkItemRow(row.workItem),
	}));
	const last = data.at(-1);
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last
				? { at: last.proposal.createdAt, id: last.proposal.id }
				: null,
		observedAt: p.observedAt,
	};
}

export type RequestedWorkApprovalEventRow = Pick<
	WorkApprovalProposal,
	| "id"
	| "workItemId"
	| "action"
	| "authorityKey"
	| "approverType"
	| "approverId"
	| "expiresAt"
	| "createdAt"
>;

/**
 * Org-scoped ascending keyset read of approval requests, projected as the
 * `work.approval.requested` MCP event. The proposal body and rationale are
 * deliberately not selected.
 */
export async function listRequestedWorkApprovalEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		workItemId?: string;
		approverId?: string;
		excludeProjectId?: string;
		limit: number;
	},
): Promise<RequestedWorkApprovalEventRow[]> {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return db
		.select({
			id: workApprovalProposals.id,
			workItemId: workApprovalProposals.workItemId,
			action: workApprovalProposals.action,
			authorityKey: workApprovalProposals.authorityKey,
			approverType: workApprovalProposals.approverType,
			approverId: workApprovalProposals.approverId,
			expiresAt: workApprovalProposals.expiresAt,
			createdAt: workApprovalProposals.createdAt,
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				excludeWorkItemProject(
					db,
					workApprovalProposals.workItemId,
					p.orgId,
					p.excludeProjectId,
				),
				p.workItemId
					? eq(workApprovalProposals.workItemId, p.workItemId)
					: undefined,
				p.approverId
					? eq(workApprovalProposals.approverId, p.approverId)
					: undefined,
				p.after
					? sql`(${workApprovalProposals.createdAt}>${p.after.at} OR (${workApprovalProposals.createdAt}=${p.after.at} AND ${workApprovalProposals.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(
			asc(workApprovalProposals.createdAt),
			asc(workApprovalProposals.id),
		)
		.limit(p.limit);
}

/** Newest approval request position in the org, used to poll "from now". */
export async function getLatestWorkApprovalPosition(
	db: DbQueryClient,
	orgId: string,
	excludeProjectId?: string,
): Promise<{ at: string; id: string } | null> {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const [row] = await db
		.select({
			at: workApprovalProposals.createdAt,
			id: workApprovalProposals.id,
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, orgId),
				excludeWorkItemProject(
					db,
					workApprovalProposals.workItemId,
					orgId,
					excludeProjectId,
				),
			),
		)
		.orderBy(
			desc(workApprovalProposals.createdAt),
			desc(workApprovalProposals.id),
		)
		.limit(1);
	return row ?? null;
}
