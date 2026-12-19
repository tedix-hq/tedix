import type {
	EntrustmentLevel,
	EntrustmentScope,
} from "@tedix/api-contract/schemas/earned-delegation";
import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lte,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	type PromotionDecisionRow,
	promotionDecisions,
	tediEntrustmentGrants,
} from "../../schema/earned-delegation-authority";
import {
	type EntrustableActivityRow,
	tediRoleAssignments,
} from "../../schema/earned-delegation-roles";
import { EarnedDelegationError } from "./authority-policy";
import { isPositiveDecision } from "./decision-settlement-policy";

export async function applyApprovedPromotionDecision(
	db: DbQueryClient,
	decision: PromotionDecisionRow,
	input: {
		organizationId: string;
		decidedByType: NonNullable<PromotionDecisionRow["decidedByType"]>;
		decidedById: string;
		reason?: string | null;
		now: string;
	},
	activity: EntrustableActivityRow | null,
	settlementRevisionFence: SQL<unknown>,
	evidenceSnapshot: PromotionDecisionRow["evidenceSnapshot"],
	evidenceSnapshotHash: string,
): Promise<PromotionDecisionRow | undefined> {
	const buildMarkAppliedStatement = (targetAppliedCondition: SQL<unknown>) =>
		db
			.update(promotionDecisions)
			.set({
				status: "applied",
				appliedAt: input.now,
				updatedAt: input.now,
				evidenceSnapshot,
			})
			.where(
				and(
					eq(promotionDecisions.id, decision.id),
					eq(promotionDecisions.status, "approved"),
					eq(promotionDecisions.decidedByType, input.decidedByType),
					eq(promotionDecisions.decidedById, input.decidedById),
					settlementRevisionFence,
					targetAppliedCondition,
				),
			)
			.returning();

	if (decision.kind === "role_change") {
		if (
			!decision.roleAssignmentId ||
			!decision.targetRoleKey ||
			!decision.targetRoleName ||
			decision.expectedRoleRevision == null
		) {
			throw new EarnedDelegationError(
				"invalid_transition",
				"Role change is missing its target or revision fence",
			);
		}
		const endCurrent = db
			.update(tediRoleAssignments)
			.set({
				status: "ended",
				endedAt: input.now,
				revision: decision.expectedRoleRevision + 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(tediRoleAssignments.id, decision.roleAssignmentId),
					eq(tediRoleAssignments.organizationId, input.organizationId),
					eq(tediRoleAssignments.tediId, decision.tediId),
					eq(tediRoleAssignments.status, "active"),
					eq(tediRoleAssignments.revision, decision.expectedRoleRevision),
				)!,
			)
			.returning({ id: tediRoleAssignments.id });
		const newAssignmentId = crypto.randomUUID();
		const revokeRoleBoundGrants = db
			.update(tediEntrustmentGrants)
			.set({
				status: "revoked",
				restrictedAt: input.now,
				reason: `Role assignment changed by decision ${decision.id}`,
				revision: sql`${tediEntrustmentGrants.revision} + 1`,
				lastDecisionId: decision.id,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(tediEntrustmentGrants.organizationId, input.organizationId),
					eq(tediEntrustmentGrants.tediId, decision.tediId),
					eq(tediEntrustmentGrants.roleAssignmentId, decision.roleAssignmentId),
					inArray(tediEntrustmentGrants.status, [
						"active",
						"restricted",
						"expired",
					]),
				),
			);
		const createTarget = db
			.insert(tediRoleAssignments)
			.values({
				id: newAssignmentId,
				organizationId: input.organizationId,
				tediId: decision.tediId,
				roleTemplateId: decision.targetRoleTemplateId,
				roleKey: decision.targetRoleKey,
				roleName: decision.targetRoleName,
				status: "active",
				careerStage: "shadow",
				assignedAt: input.now,
				stageChangedAt: input.now,
				endedAt: null,
				revision: 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				metadata: { previousRoleAssignmentId: decision.roleAssignmentId },
				createdAt: input.now,
				updatedAt: input.now,
			})
			.returning({ id: tediRoleAssignments.id });
		const [ended, , changed, applied] = await db.batch([
			endCurrent,
			revokeRoleBoundGrants,
			createTarget,
			buildMarkAppliedStatement(
				and(
					exists(
						db
							.select({ one: sql`1` })
							.from(tediRoleAssignments)
							.where(
								and(
									eq(tediRoleAssignments.id, newAssignmentId),
									eq(tediRoleAssignments.status, "active"),
									eq(tediRoleAssignments.lastDecisionId, decision.id),
								),
							),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(tediEntrustmentGrants)
							.where(
								and(
									eq(
										tediEntrustmentGrants.roleAssignmentId,
										decision.roleAssignmentId,
									),
									inArray(tediEntrustmentGrants.status, [
										"active",
										"restricted",
										"expired",
									]),
								),
							),
					),
				)!,
			),
		]);
		return ended[0] && changed[0] ? applied[0] : undefined;
	} else if (decision.kind === "promote" || decision.kind === "demote") {
		if (
			!decision.roleAssignmentId ||
			!decision.fromCareerStage ||
			!decision.toCareerStage ||
			decision.expectedRoleRevision == null
		)
			throw new EarnedDelegationError(
				"invalid_transition",
				"Career decision is missing its revision fence",
			);
		const targetChange = db
			.update(tediRoleAssignments)
			.set({
				careerStage: decision.toCareerStage,
				stageChangedAt: input.now,
				revision: decision.expectedRoleRevision + 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(tediRoleAssignments.id, decision.roleAssignmentId),
					eq(tediRoleAssignments.organizationId, input.organizationId),
					eq(tediRoleAssignments.tediId, decision.tediId),
					eq(tediRoleAssignments.status, "active"),
					eq(tediRoleAssignments.revision, decision.expectedRoleRevision),
					eq(tediRoleAssignments.careerStage, decision.fromCareerStage),
					decision.kind === "promote" ? settlementRevisionFence : sql`1 = 1`,
				),
			)
			.returning({ id: tediRoleAssignments.id });
		const [changed, applied] = await db.batch([
			targetChange,
			buildMarkAppliedStatement(
				exists(
					db
						.select({ one: sql`1` })
						.from(tediRoleAssignments)
						.where(
							and(
								eq(tediRoleAssignments.id, decision.roleAssignmentId),
								eq(tediRoleAssignments.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	} else if (decision.kind === "grant") {
		if (
			!activity ||
			!decision.toEntrustmentLevel ||
			!decision.targetScope ||
			!decision.targetExpiresAt ||
			!decision.targetNextReviewAt
		)
			throw new EarnedDelegationError(
				"invalid_transition",
				"Grant decision is missing its authority scope",
			);
		const grantId = crypto.randomUUID();
		const targetChange = db
			.insert(tediEntrustmentGrants)
			.select(
				db
					.select({
						id: sql<string>`${grantId}`.as("id"),
						organizationId: sql<string>`${input.organizationId}`.as(
							"organization_id",
						),
						tediId: sql<string>`${decision.tediId}`.as("tedi_id"),
						roleAssignmentId: sql<
							string | null
						>`${decision.roleAssignmentId}`.as("role_assignment_id"),
						activityId: sql<string>`${activity.id}`.as("activity_id"),
						level: sql<EntrustmentLevel>`${decision.toEntrustmentLevel}`.as(
							"level",
						),
						status: sql<"active">`'active'`.as("status"),
						scope:
							sql<EntrustmentScope>`${JSON.stringify(decision.targetScope)}`.as(
								"scope",
							),
						revision: sql<number>`1`.as("revision"),
						lastCertifiedAt: sql<string>`${input.now}`.as("last_certified_at"),
						expiresAt: sql<string>`${decision.targetExpiresAt}`.as(
							"expires_at",
						),
						nextReviewAt: sql<string>`${decision.targetNextReviewAt}`.as(
							"next_review_at",
						),
						restrictedAt: sql<string | null>`NULL`.as("restricted_at"),
						reason: sql<string | null>`${input.reason ?? decision.reason}`.as(
							"reason",
						),
						lastDecisionId: sql<string>`${decision.id}`.as("last_decision_id"),
						activityVersion: sql<number>`${activity.version}`.as(
							"activity_version",
						),
						rubricHash: sql<string>`${activity.rubricHash}`.as("rubric_hash"),
						evidencePolicyHash: sql<string>`${activity.evidencePolicyHash}`.as(
							"evidence_policy_hash",
						),
						evidenceSnapshotHash: sql<string>`${evidenceSnapshotHash}`.as(
							"evidence_snapshot_hash",
						),
						grantedByType: sql<
							"user" | "api_key" | "certification_service"
						>`${input.decidedByType}`.as("granted_by_type"),
						grantedById: sql<string>`${input.decidedById}`.as("granted_by_id"),
						createdAt: sql<string>`${input.now}`.as("created_at"),
						updatedAt: sql<string>`${input.now}`.as("updated_at"),
					})
					.from(promotionDecisions)
					.where(
						and(
							eq(promotionDecisions.id, decision.id),
							eq(promotionDecisions.status, "approved"),
							settlementRevisionFence,
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: tediEntrustmentGrants.id });
		const [changed, applied] = await db.batch([
			targetChange,
			buildMarkAppliedStatement(
				exists(
					db
						.select({ one: sql`1` })
						.from(tediEntrustmentGrants)
						.where(
							and(
								eq(tediEntrustmentGrants.organizationId, input.organizationId),
								eq(tediEntrustmentGrants.tediId, decision.tediId),
								eq(tediEntrustmentGrants.activityId, activity.id),
								eq(tediEntrustmentGrants.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	} else {
		if (
			!activity ||
			!decision.fromEntrustmentLevel ||
			!decision.fromEntrustmentStatus ||
			decision.expectedEntrustmentRevision == null
		)
			throw new EarnedDelegationError(
				"invalid_transition",
				"Entrustment decision is missing its revision fence",
			);
		const positiveGrant = isPositiveDecision(decision.kind);
		const expectedStatusCondition =
			decision.fromEntrustmentStatus === "active"
				? and(
						eq(tediEntrustmentGrants.status, "active"),
						or(
							isNull(tediEntrustmentGrants.expiresAt),
							gt(tediEntrustmentGrants.expiresAt, input.now),
						),
					)
				: decision.fromEntrustmentStatus === "expired"
					? and(
							eq(tediEntrustmentGrants.status, "active"),
							lte(tediEntrustmentGrants.expiresAt, input.now),
						)
					: eq(tediEntrustmentGrants.status, decision.fromEntrustmentStatus);
		const targetChange = db
			.update(tediEntrustmentGrants)
			.set({
				level: positiveGrant
					? (decision.toEntrustmentLevel ?? decision.fromEntrustmentLevel)
					: decision.fromEntrustmentLevel,
				status:
					decision.kind === "restrict"
						? "restricted"
						: decision.kind === "revoke"
							? "revoked"
							: "active",
				scope: positiveGrant ? (decision.targetScope ?? undefined) : undefined,
				revision: decision.expectedEntrustmentRevision + 1,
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
			})
			.where(
				and(
					eq(tediEntrustmentGrants.organizationId, input.organizationId),
					eq(tediEntrustmentGrants.tediId, decision.tediId),
					eq(tediEntrustmentGrants.activityId, activity.id),
					eq(
						tediEntrustmentGrants.revision,
						decision.expectedEntrustmentRevision,
					),
					eq(tediEntrustmentGrants.level, decision.fromEntrustmentLevel),
					expectedStatusCondition,
					positiveGrant ? settlementRevisionFence : sql`1 = 1`,
				),
			)
			.returning({ id: tediEntrustmentGrants.id });
		const [changed, applied] = await db.batch([
			targetChange,
			buildMarkAppliedStatement(
				exists(
					db
						.select({ one: sql`1` })
						.from(tediEntrustmentGrants)
						.where(
							and(
								eq(tediEntrustmentGrants.organizationId, input.organizationId),
								eq(tediEntrustmentGrants.tediId, decision.tediId),
								eq(tediEntrustmentGrants.activityId, activity.id),
								eq(tediEntrustmentGrants.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	}
}
