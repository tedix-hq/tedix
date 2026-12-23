import {
	and,
	eq,
	exists,
	isNull,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { earnedDelegationEvidenceRevisions } from "../../schema/competency-observations";
import {
	type PromotionDecisionRow,
	promotionDecisionObservations,
} from "../../schema/earned-delegation-promotions";
import {
	entrustableActivities,
	type EntrustableActivityRow,
} from "../../schema/earned-delegation-roles";
import {
	assertScopeWithinActivity,
	CAREER_POLICY,
	CAREER_STAGES,
	type DecisionKind,
	EarnedDelegationError,
	ENTRUSTMENT_LEVEL_ORDER,
} from "./authority-policy";
import type { PromotionReadiness } from "./promotion-readiness";
import { loadPromotionReadiness } from "./promotion-readiness-store";

export function isPositiveDecision(kind: DecisionKind): boolean {
	return ["promote", "grant", "raise", "recertify", "reinstate"].includes(kind);
}

export async function revalidatePromotionDecision(
	db: DbClient,
	decision: PromotionDecisionRow,
	input: { organizationId: string; now: string },
) {
	let activity: EntrustableActivityRow | null = null;
	let readiness: PromotionReadiness | null = null;
	let evidenceRevision: number | null = null;
	if (decision.activityId) {
		const activities = await db
			.select()
			.from(entrustableActivities)
			.where(
				and(
					eq(entrustableActivities.id, decision.activityId),
					eq(entrustableActivities.status, "active"),
					or(
						eq(entrustableActivities.organizationId, input.organizationId),
						isNull(entrustableActivities.organizationId),
					),
				),
			)
			.limit(1);
		activity = activities[0] ?? null;
		if (!activity)
			throw new EarnedDelegationError(
				"conflict",
				"Entrustable activity is no longer active",
			);
	}
	if (isPositiveDecision(decision.kind)) {
		if (activity) {
			const requestedRank = decision.toEntrustmentLevel
				? ENTRUSTMENT_LEVEL_ORDER.indexOf(decision.toEntrustmentLevel)
				: -1;
			if (
				requestedRank < 0 ||
				requestedRank >
					ENTRUSTMENT_LEVEL_ORDER.indexOf(activity.maximumLevel) ||
				!decision.targetScope ||
				!decision.targetExpiresAt ||
				!decision.targetNextReviewAt ||
				decision.targetExpiresAt <= input.now ||
				decision.targetNextReviewAt <= input.now ||
				decision.targetNextReviewAt > decision.targetExpiresAt
			) {
				throw new EarnedDelegationError(
					"invalid_transition",
					"Proposed authority no longer satisfies the activity ceiling or validity window",
				);
			}
			assertScopeWithinActivity(decision.targetScope, activity);
			if (
				decision.evidenceSnapshot.activityVersion !== activity.version ||
				decision.evidenceSnapshot.rubricHash !== activity.rubricHash ||
				decision.evidenceSnapshot.evidencePolicyHash !==
					activity.evidencePolicyHash
			) {
				throw new EarnedDelegationError(
					"conflict",
					"The activity rubric or evidence policy changed after proposal",
				);
			}
		}
		const policy = activity?.evidencePolicy ?? {
			...CAREER_POLICY,
			requireLearningTransfer:
				decision.toCareerStage != null &&
				CAREER_STAGES.indexOf(decision.toCareerStage) >=
					CAREER_STAGES.indexOf("lead"),
		};
		const readinessSnapshot = await loadPromotionReadiness(db, {
			organizationId: input.organizationId,
			tediId: decision.tediId,
			activityId: activity?.id ?? null,
			policy,
			requiredEnvironments: decision.targetScope?.environments,
			now: input.now,
		});
		readiness = readinessSnapshot.readiness;
		evidenceRevision = readinessSnapshot.evidenceRevision;
		if (!readiness.eligible)
			throw new EarnedDelegationError(
				"ineligible",
				`Promotion evidence regressed: ${readiness.reasons.join("; ")}`,
			);
		const linked = await db
			.select({ observationId: promotionDecisionObservations.observationId })
			.from(promotionDecisionObservations)
			.where(
				and(
					eq(
						promotionDecisionObservations.organizationId,
						input.organizationId,
					),
					eq(promotionDecisionObservations.decisionId, decision.id),
				),
			);
		const currentEligible = new Set(readiness.eligibleObservationIds);
		if (
			linked.length === 0 ||
			linked.some((edge) => !currentEligible.has(edge.observationId))
		) {
			throw new EarnedDelegationError(
				"ineligible",
				"Canonical proposal evidence is no longer eligible",
			);
		}
	}
	return { activity, readiness, evidenceRevision };
}

export function buildSettlementRevisionFence(
	db: DbQueryClient,
	decision: PromotionDecisionRow,
	activity: EntrustableActivityRow | null,
	evidenceRevision: number | null,
): SQL<unknown> {
	const evidenceRevisionFence: SQL<unknown> =
		evidenceRevision == null
			? sql`1 = 1`
			: evidenceRevision === 0
				? notExists(
						db
							.select({ one: sql`1` })
							.from(earnedDelegationEvidenceRevisions)
							.where(
								and(
									eq(
										earnedDelegationEvidenceRevisions.organizationId,
										decision.organizationId,
									),
									eq(earnedDelegationEvidenceRevisions.tediId, decision.tediId),
								),
							),
					)
				: exists(
						db
							.select({ one: sql`1` })
							.from(earnedDelegationEvidenceRevisions)
							.where(
								and(
									eq(
										earnedDelegationEvidenceRevisions.organizationId,
										decision.organizationId,
									),
									eq(earnedDelegationEvidenceRevisions.tediId, decision.tediId),
									eq(
										earnedDelegationEvidenceRevisions.revision,
										evidenceRevision,
									),
								),
							),
					);
	const activityRevisionFence: SQL<unknown> = activity
		? exists(
				db
					.select({ one: sql`1` })
					.from(entrustableActivities)
					.where(
						and(
							eq(entrustableActivities.id, activity.id),
							eq(entrustableActivities.status, "active"),
							eq(entrustableActivities.version, activity.version),
							eq(entrustableActivities.rubricHash, activity.rubricHash),
							eq(
								entrustableActivities.evidencePolicyHash,
								activity.evidencePolicyHash,
							),
						),
					),
			)
		: sql`1 = 1`;
	return and(evidenceRevisionFence, activityRevisionFence)!;
}
