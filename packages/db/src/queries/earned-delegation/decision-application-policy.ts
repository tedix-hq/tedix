import { and, eq, gt, isNull, lte, or } from "drizzle-orm";
import { tediEntrustmentGrants } from "../../schema/earned-delegation-entrustments";
import type { PromotionDecisionRow } from "../../schema/earned-delegation-promotions";
import type { EntrustableActivityRow } from "../../schema/earned-delegation-roles";
import { EarnedDelegationError } from "./authority-policy";
import { isPositiveDecision } from "./decision-settlement-policy";

export function requireRoleChangeTarget(decision: PromotionDecisionRow) {
	const {
		roleAssignmentId,
		targetRoleKey,
		targetRoleName,
		expectedRoleRevision,
	} = decision;
	if (
		!roleAssignmentId ||
		!targetRoleKey ||
		!targetRoleName ||
		expectedRoleRevision == null
	) {
		throw new EarnedDelegationError(
			"invalid_transition",
			"Role change is missing its target or revision fence",
		);
	}
	return {
		roleAssignmentId,
		targetRoleKey,
		targetRoleName,
		expectedRoleRevision,
	};
}

export function requireCareerTransition(decision: PromotionDecisionRow) {
	const {
		roleAssignmentId,
		fromCareerStage,
		toCareerStage,
		expectedRoleRevision,
	} = decision;
	if (
		!roleAssignmentId ||
		!fromCareerStage ||
		!toCareerStage ||
		expectedRoleRevision == null
	) {
		throw new EarnedDelegationError(
			"invalid_transition",
			"Career decision is missing its revision fence",
		);
	}
	return {
		roleAssignmentId,
		fromCareerStage,
		toCareerStage,
		expectedRoleRevision,
	};
}

export function requireGrantTarget(
	decision: PromotionDecisionRow,
	activity: EntrustableActivityRow | null,
) {
	const {
		toEntrustmentLevel,
		targetScope,
		targetExpiresAt,
		targetNextReviewAt,
	} = decision;
	if (
		!activity ||
		!toEntrustmentLevel ||
		!targetScope ||
		!targetExpiresAt ||
		!targetNextReviewAt
	) {
		throw new EarnedDelegationError(
			"invalid_transition",
			"Grant decision is missing its authority scope",
		);
	}
	return {
		activity,
		toEntrustmentLevel,
		targetScope,
		targetExpiresAt,
		targetNextReviewAt,
	};
}

export function buildEntrustmentUpdatePolicy(
	decision: PromotionDecisionRow,
	activity: EntrustableActivityRow | null,
	input: { now: string; reason?: string | null },
	evidenceSnapshotHash: string,
) {
	const {
		fromEntrustmentLevel,
		fromEntrustmentStatus,
		expectedEntrustmentRevision,
	} = decision;
	if (
		!activity ||
		!fromEntrustmentLevel ||
		!fromEntrustmentStatus ||
		expectedEntrustmentRevision == null
	) {
		throw new EarnedDelegationError(
			"invalid_transition",
			"Entrustment decision is missing its revision fence",
		);
	}

	const positiveGrant = isPositiveDecision(decision.kind);
	const expectedStatusCondition =
		fromEntrustmentStatus === "active"
			? and(
					eq(tediEntrustmentGrants.status, "active"),
					or(
						isNull(tediEntrustmentGrants.expiresAt),
						gt(tediEntrustmentGrants.expiresAt, input.now),
					),
				)
			: fromEntrustmentStatus === "expired"
				? and(
						eq(tediEntrustmentGrants.status, "active"),
						lte(tediEntrustmentGrants.expiresAt, input.now),
					)
				: eq(tediEntrustmentGrants.status, fromEntrustmentStatus);
	const values = {
		level: positiveGrant
			? (decision.toEntrustmentLevel ?? fromEntrustmentLevel)
			: fromEntrustmentLevel,
		status:
			decision.kind === "restrict"
				? "restricted"
				: decision.kind === "revoke"
					? "revoked"
					: "active",
		scope: positiveGrant ? (decision.targetScope ?? undefined) : undefined,
		revision: expectedEntrustmentRevision + 1,
		lastCertifiedAt: positiveGrant ? input.now : undefined,
		expiresAt: positiveGrant
			? (decision.targetExpiresAt ?? undefined)
			: undefined,
		nextReviewAt: positiveGrant
			? (decision.targetNextReviewAt ?? undefined)
			: undefined,
		restrictedAt: positiveGrant ? null : input.now,
		reason: input.reason ?? decision.reason,
		lastDecisionId: decision.id,
		activityVersion: activity.version,
		rubricHash: activity.rubricHash,
		evidencePolicyHash: activity.evidencePolicyHash,
		evidenceSnapshotHash,
		updatedAt: input.now,
	} satisfies Partial<typeof tediEntrustmentGrants.$inferInsert>;

	return {
		activityId: activity.id,
		fromEntrustmentLevel,
		expectedEntrustmentRevision,
		expectedStatusCondition,
		positiveGrant,
		values,
	};
}
