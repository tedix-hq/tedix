import { and, eq, isNull, or } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { tediEntrustmentGrants } from "../../schema/earned-delegation-entrustments";
import { promotionDecisions } from "../../schema/earned-delegation-promotions";
import {
	entrustableActivities,
	tediRoleAssignments,
} from "../../schema/earned-delegation-roles";
import { EarnedDelegationError } from "./authority-policy";

export async function findMatchingPromotionProposal(
	db: DbQueryClient,
	input: { organizationId: string; clientProposalId: string },
	inputHash: string,
) {
	const [proposal] = await db
		.select()
		.from(promotionDecisions)
		.where(
			and(
				eq(promotionDecisions.organizationId, input.organizationId),
				eq(promotionDecisions.clientProposalId, input.clientProposalId),
			),
		)
		.limit(1);
	if (proposal && proposal.inputHash !== inputHash) {
		throw new EarnedDelegationError(
			"conflict",
			"Proposal idempotency key was reused with different authority",
		);
	}
	return proposal;
}

export async function readPromotionProposalAuthority(
	db: DbQueryClient,
	input: { organizationId: string; tediId: string; activityId?: string | null },
) {
	const [role] = await db
		.select()
		.from(tediRoleAssignments)
		.where(
			and(
				eq(tediRoleAssignments.organizationId, input.organizationId),
				eq(tediRoleAssignments.tediId, input.tediId),
				eq(tediRoleAssignments.status, "active"),
			),
		)
		.limit(1);
	if (!input.activityId) {
		return { role: role ?? null, activity: null, grant: null };
	}

	const [activity] = await db
		.select()
		.from(entrustableActivities)
		.where(
			and(
				eq(entrustableActivities.id, input.activityId),
				eq(entrustableActivities.status, "active"),
				or(
					eq(entrustableActivities.organizationId, input.organizationId),
					isNull(entrustableActivities.organizationId),
				),
			),
		)
		.limit(1);
	const [grant] = await db
		.select()
		.from(tediEntrustmentGrants)
		.where(
			and(
				eq(tediEntrustmentGrants.organizationId, input.organizationId),
				eq(tediEntrustmentGrants.tediId, input.tediId),
				eq(tediEntrustmentGrants.activityId, input.activityId),
			),
		)
		.limit(1);
	return {
		role: role ?? null,
		activity: activity ?? null,
		grant: grant ?? null,
	};
}
