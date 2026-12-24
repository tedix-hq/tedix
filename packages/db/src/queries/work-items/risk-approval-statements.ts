import type { workItems } from "../../schema-pg/core";
import { workApprovalProposals } from "../../schema-pg/core";
import { and, eq, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import {
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
} from "./planning-approval";

export function buildWorkRiskApprovalsStatement(
	db: DbQueryClient,
	item: WorkItem | typeof workItems,
	now: string,
) {
	return db
		.select({
			approverType: workApprovalProposals.approverType,
			approverId: workApprovalProposals.approverId,
			workItemVersion: workApprovalProposals.workItemVersion,
			status: workApprovalProposals.status,
			expiresAt: sql<string>`${workApprovalProposals.expiresAt}`.as(
				"risk_approval_expires_at",
			),
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				or(
					eq(workApprovalProposals.workItemVersion, item.version),
					and(
						ne(workApprovalProposals.status, "pending"),
						matchesWorkApprovalVersion(db, item),
					),
				),
				ownerWorkApprovalIsCurrent(db, item, now),
				eq(
					workApprovalProposals.authorityKey,
					sql`'risk:' || ${item.riskLevel}`,
				),
				eq(workApprovalProposals.action, "admission"),
			),
		)
		.limit(10);
}
