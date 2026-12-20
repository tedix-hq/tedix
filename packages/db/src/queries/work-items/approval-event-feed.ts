import { and, asc, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkApprovalProposal,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import { excludeWorkItemProject } from "./project-access";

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
