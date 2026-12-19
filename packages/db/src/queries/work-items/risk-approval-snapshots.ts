import { and, eq, ne, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workApprovalProposals as d1WorkApprovalProposals } from "../../schema/work-approvals";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
	ownerWorkDelegation,
} from "./planning-approval";
import type { buildWorkRiskApprovalsStatement } from "./risk-approval-statements";
import { workRunnerOwnerIdsByExecutor } from "./runner-owners";

type WorkRiskApprovalRows = Awaited<
	ReturnType<typeof buildWorkRiskApprovalsStatement>
>;

export interface WorkRiskApprovalSnapshot {
	ownerDelegated: boolean;
	riskApprovals: WorkRiskApprovalRows;
	runnerOwnerIds?: readonly string[];
}

/**
 * The approval and delegation facts `ensureWorkRiskApproval` reads for many
 * Work Items, loaded in a fixed number of queries instead of one to three per
 * item. Pass an item's entry as that call's snapshot; Work without an entry
 * falls back to reading its own facts.
 */
export async function loadWorkRiskApprovalSnapshots(
	db: DbQueryClient,
	orgId: string,
	items: readonly WorkItem[],
	now: string,
) {
	const snapshots = new Map<string, WorkRiskApprovalSnapshot>();
	const risky = items.filter(
		(item) =>
			item.orgId === orgId &&
			item.disposition === "accepted" &&
			["high", "critical"].includes(item.riskLevel),
	);
	if (!risky.length) return snapshots;
	const ids = risky.map((item) => item.id);
	const workItems = coreTable(db, d1WorkItems);
	const proposals = coreTable(db, d1WorkApprovalProposals);
	const highIds = risky
		.filter((item) => item.riskLevel === "high")
		.map((item) => item.id);
	const [approvalRows, delegationRows] = await Promise.all([
		db
			.select({
				workItemId: proposals.workItemId,
				itemVersion: workItems.version,
				itemRiskLevel: workItems.riskLevel,
				approverType: proposals.approverType,
				approverId: proposals.approverId,
				workItemVersion: proposals.workItemVersion,
				status: proposals.status,
				expiresAt: sql<string>`${proposals.expiresAt}`.as(
					"risk_approval_expires_at",
				),
			})
			.from(proposals)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, proposals.orgId),
					eq(workItems.id, proposals.workItemId),
				),
			)
			.where(
				and(
					eq(proposals.orgId, orgId),
					anyIds(db, proposals.workItemId, ids),
					or(
						eq(proposals.workItemVersion, workItems.version),
						and(
							ne(proposals.status, "pending"),
							matchesWorkApprovalVersion(db, workItems),
						),
					),
					ownerWorkApprovalIsCurrent(db, workItems, now),
					eq(proposals.authorityKey, sql`'risk:' || ${workItems.riskLevel}`),
					eq(proposals.action, "admission"),
				),
			),
		highIds.length
			? db
					.select({
						id: workItems.id,
						delegated: ownerWorkDelegation(db, workItems, now).as(
							"owner_delegated",
						),
					})
					.from(workItems)
					.where(
						and(eq(workItems.orgId, orgId), anyIds(db, workItems.id, highIds)),
					)
			: Promise.resolve([] as { id: string; delegated: boolean }[]),
	]);
	const delegated = new Map(
		delegationRows.map((row) => [row.id, row.delegated]),
	);
	const riskyById = new Map(risky.map((item) => [item.id, item]));
	const changed = new Set<string>();
	const approvalsByItem = new Map<string, WorkRiskApprovalRows>();
	for (const {
		workItemId,
		itemVersion,
		itemRiskLevel,
		...row
	} of approvalRows) {
		const item = riskyById.get(workItemId);
		if (!item) continue;
		if (item.version !== itemVersion || item.riskLevel !== itemRiskLevel) {
			changed.add(workItemId);
			continue;
		}
		const rows = approvalsByItem.get(workItemId) ?? [];
		if (rows.length < 10) rows.push(row);
		approvalsByItem.set(workItemId, rows);
	}
	const runnerExecutors = new Set<string>();
	for (const item of risky)
		if (
			item.executorType === "external_agent" &&
			item.executorId &&
			approvalsByItem
				.get(item.id)
				?.some(
					(row) => row.status === "approved" && row.approverType === "user",
				)
		)
			runnerExecutors.add(item.executorId);
	const runnerOwners = await workRunnerOwnerIdsByExecutor(
		db,
		orgId,
		[...runnerExecutors],
		now,
	);
	for (const item of risky) {
		// Work that changed since it was read keeps its own up-to-date reads.
		if (
			changed.has(item.id) ||
			(item.riskLevel === "high" && !delegated.has(item.id))
		)
			continue;
		snapshots.set(item.id, {
			ownerDelegated: delegated.get(item.id) ?? false,
			riskApprovals: approvalsByItem.get(item.id) ?? [],
			runnerOwnerIds:
				item.executorType === "external_agent" && item.executorId
					? (runnerOwners.get(item.executorId) ?? [])
					: [],
		});
	}
	return snapshots;
}
