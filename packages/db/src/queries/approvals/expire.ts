import { announceApprovalChange } from "../../core-store/work-change";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { anyIds } from "../../core-store/pg-sql";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { pendingApproval } from "../../schema/approvals";

/**
 * Mark expired pending requests as "expired", optionally for one organization.
 * An approval is expired when its expiresAt timestamp is in the past.
 */
export async function expireStaleApprovals(
	db: DbClient,
	options: {
		organizationId?: string;
		resolvedBy?: string;
		dueIds?: string[];
	} = {},
): Promise<number> {
	const now = new Date().toISOString();
	const result = await db
		.update(tediApprovalRequests)
		.set({
			status: "expired",
			resolvedAt: now,
			...(options.resolvedBy
				? {
						resolvedBy: options.resolvedBy,
						resolution: "Expired: no one answered in time, so it did not run.",
					}
				: {}),
		})
		.where(
			and(
				// States idx_approval_requests_pending_expiry's condition, so the
				// sweep reads the requests it closes instead of the whole table.
				pendingApproval,
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				options.dueIds
					? anyIds(tediApprovalRequests.id, options.dueIds)
					: undefined,
				sql`${tediApprovalRequests.expiresAt} <= ${now}`,
				options.organizationId
					? eq(tediApprovalRequests.orgId, options.organizationId)
					: undefined,
			),
		)
		.returning({
			id: tediApprovalRequests.id,
			orgId: tediApprovalRequests.orgId,
		});
	for (const orgId of new Set(result.map((row) => row.orgId)))
		announceApprovalChange(orgId);
	return result.length;
}
