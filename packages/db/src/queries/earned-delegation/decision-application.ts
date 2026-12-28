import type {
	EntrustmentLevel,
	EntrustmentScope,
} from "@tedix/api-contract/schemas/earned-delegation";
import {
	and,
	eq,
	exists,
	inArray,
	notExists,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonParameter } from "../../core-store/pg-sql";
import {
	tediEntrustmentGrants,
	promotionDecisions,
} from "../../schema-pg/tables/evaluations";
import { tediRoleAssignments } from "../../schema-pg/tables/tedis";
import type { PromotionDecisionRow } from "../../schema/earned-delegation-promotions";
import type { EntrustableActivityRow } from "../../schema/earned-delegation-roles";
import {
	buildEntrustmentUpdatePolicy,
	requireCareerTransition,
	requireGrantTarget,
	requireRoleChangeTarget,
} from "./decision-application-policy";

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
		const {
			roleAssignmentId,
			targetRoleKey,
			targetRoleName,
			expectedRoleRevision,
		} = requireRoleChangeTarget(decision);
		const endCurrent = db
			.update(tediRoleAssignments)
			.set({
				status: "ended",
				endedAt: input.now,
				revision: expectedRoleRevision + 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(tediRoleAssignments.id, roleAssignmentId),
					eq(tediRoleAssignments.organizationId, input.organizationId),
					eq(tediRoleAssignments.tediId, decision.tediId),
					eq(tediRoleAssignments.status, "active"),
					eq(tediRoleAssignments.revision, expectedRoleRevision),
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
					eq(tediEntrustmentGrants.roleAssignmentId, roleAssignmentId),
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
				roleKey: targetRoleKey,
				roleName: targetRoleName,
				status: "active",
				careerStage: "shadow",
				assignedAt: input.now,
				stageChangedAt: input.now,
				endedAt: null,
				revision: 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				metadata: { previousRoleAssignmentId: roleAssignmentId },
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
									eq(tediEntrustmentGrants.roleAssignmentId, roleAssignmentId),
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
		const {
			roleAssignmentId,
			fromCareerStage,
			toCareerStage,
			expectedRoleRevision,
		} = requireCareerTransition(decision);
		const targetChange = db
			.update(tediRoleAssignments)
			.set({
				careerStage: toCareerStage,
				stageChangedAt: input.now,
				revision: expectedRoleRevision + 1,
				lastDecisionId: decision.id,
				evidenceSnapshotHash,
				updatedAt: input.now,
			})
			.where(
				and(
					eq(tediRoleAssignments.id, roleAssignmentId),
					eq(tediRoleAssignments.organizationId, input.organizationId),
					eq(tediRoleAssignments.tediId, decision.tediId),
					eq(tediRoleAssignments.status, "active"),
					eq(tediRoleAssignments.revision, expectedRoleRevision),
					eq(tediRoleAssignments.careerStage, fromCareerStage),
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
								eq(tediRoleAssignments.id, roleAssignmentId),
								eq(tediRoleAssignments.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	} else if (decision.kind === "grant") {
		const {
			activity: grantActivity,
			toEntrustmentLevel,
			targetScope,
			targetExpiresAt,
			targetNextReviewAt,
		} = requireGrantTarget(decision, activity);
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
						activityId: sql<string>`${grantActivity.id}`.as("activity_id"),
						level: sql<EntrustmentLevel>`${toEntrustmentLevel}`.as("level"),
						status: sql<"active">`'active'`.as("status"),
						scope: sql<EntrustmentScope>`${jsonParameter(targetScope)}`.as(
							"scope",
						),
						revision: sql<number>`1`.as("revision"),
						lastCertifiedAt: sql<string>`${input.now}`.as("last_certified_at"),
						expiresAt: sql<string>`${targetExpiresAt}`.as("expires_at"),
						nextReviewAt: sql<string>`${targetNextReviewAt}`.as(
							"next_review_at",
						),
						restrictedAt: sql<string | null>`NULL`.as("restricted_at"),
						reason: sql<string | null>`${input.reason ?? decision.reason}`.as(
							"reason",
						),
						lastDecisionId: sql<string>`${decision.id}`.as("last_decision_id"),
						activityVersion: sql<number>`${grantActivity.version}`.as(
							"activity_version",
						),
						rubricHash: sql<string>`${grantActivity.rubricHash}`.as(
							"rubric_hash",
						),
						evidencePolicyHash:
							sql<string>`${grantActivity.evidencePolicyHash}`.as(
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
								eq(tediEntrustmentGrants.activityId, grantActivity.id),
								eq(tediEntrustmentGrants.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	} else {
		const {
			activityId,
			fromEntrustmentLevel,
			expectedEntrustmentRevision,
			expectedStatusCondition,
			positiveGrant,
			values,
		} = buildEntrustmentUpdatePolicy(
			decision,
			activity,
			input,
			evidenceSnapshotHash,
		);
		const targetChange = db
			.update(tediEntrustmentGrants)
			.set(values)
			.where(
				and(
					eq(tediEntrustmentGrants.organizationId, input.organizationId),
					eq(tediEntrustmentGrants.tediId, decision.tediId),
					eq(tediEntrustmentGrants.activityId, activityId),
					eq(tediEntrustmentGrants.revision, expectedEntrustmentRevision),
					eq(tediEntrustmentGrants.level, fromEntrustmentLevel),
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
								eq(tediEntrustmentGrants.activityId, activityId),
								eq(tediEntrustmentGrants.lastDecisionId, decision.id),
							),
						),
				),
			),
		]);
		return changed[0] ? applied[0] : undefined;
	}
}
