import { ownerGrantLevel } from "@tedix/api-contract/schemas/earned-delegation";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/dialect";
import {
	competencyObservationAttestations,
	competencyObservations,
} from "../../schema/competency-observations";
import { delegationValueClaims } from "../../schema/delegation-value-claims";
import {
	entrustableActivities,
	tediRoleAssignments,
} from "../../schema/earned-delegation-roles";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { requireScopedTedi } from "./authority-policy";
import { evaluateDelegationYield } from "./delegation-yield";
import { listOwnerPermissionSettings } from "./owner-permissions";
import { evaluateValidatedExperience } from "./validated-experience";

type AttestationForEvaluation =
	typeof competencyObservationAttestations.$inferSelect;

export async function getDelegationProfile(
	db: DbClient,
	input: { organizationId: string; tediId: string; now: string },
) {
	const roleHistoryLimit = 200;
	const observationScanLimit = 1_000;
	const attestationBatchSize = 50;
	await requireScopedTedi(db, input.organizationId, input.tediId);
	const roleScope = and(
		eq(tediRoleAssignments.organizationId, input.organizationId),
		eq(tediRoleAssignments.tediId, input.tediId),
	);
	const roleReads = db.batch([
		db
			.select()
			.from(tediRoleAssignments)
			.where(and(roleScope, eq(tediRoleAssignments.status, "active")))
			.limit(1),
		db
			.select()
			.from(tediRoleAssignments)
			.where(roleScope)
			.orderBy(
				desc(tediRoleAssignments.assignedAt),
				desc(tediRoleAssignments.id),
			)
			.limit(roleHistoryLimit),
	]);
	const [roles, grants, observationRows, ownerSettings] = await Promise.all([
		roleReads,
		// RQB nests grants under their activity and aliases every selected key, so
		// the two tables' shared id/status/json column names cannot collapse in D1.
		db.query.entrustableActivities
			.findMany({
				where: {
					entrustmentGrants: {
						organizationId: input.organizationId,
						tediId: input.tediId,
					},
				},
				with: {
					entrustmentGrants: {
						where: {
							organizationId: input.organizationId,
							tediId: input.tediId,
						},
					},
				},
				orderBy: { key: "asc" },
			})
			.then((activities) =>
				activities.flatMap(({ entrustmentGrants, ...activity }) =>
					entrustmentGrants.map((grant) => ({ grant, activity })),
				),
			),
		db
			.select()
			.from(competencyObservations)
			.where(
				and(
					eq(competencyObservations.organizationId, input.organizationId),
					eq(competencyObservations.tediId, input.tediId),
				),
			)
			.orderBy(
				desc(competencyObservations.occurredAt),
				desc(competencyObservations.createdAt),
				desc(competencyObservations.id),
			)
			.limit(observationScanLimit + 1),
		listOwnerPermissionSettings(db, {
			organizationId: input.organizationId,
			tediIds: [input.tediId],
		}),
	]);
	const removedByOwner = new Set(
		ownerSettings
			.filter((setting) => setting.setting === "removed")
			.map((setting) => setting.activityId),
	);
	const grantedSettings = ownerSettings.filter(
		(setting) => setting.setting === "granted",
	);
	const grantedActivities = (
		await Promise.all(
			chunkForBoundParams(
				grantedSettings.map((setting) => setting.activityId),
				50,
			).map((activityIds) =>
				db
					.select()
					.from(entrustableActivities)
					.where(
						and(
							inArray(entrustableActivities.id, activityIds),
							eq(entrustableActivities.status, "active"),
							or(
								eq(entrustableActivities.organizationId, input.organizationId),
								isNull(entrustableActivities.organizationId),
							),
						),
					),
			),
		)
	).flat();
	const truncated = observationRows.length > observationScanLimit;
	const observations = observationRows.slice(0, observationScanLimit);
	const observationIds = observations.map((observation) => observation.id);
	const valueClaimBatches = await Promise.all(
		Array.from(
			{ length: Math.ceil(observationIds.length / attestationBatchSize) },
			(_, batchIndex) =>
				db
					.select()
					.from(delegationValueClaims)
					.where(
						and(
							eq(delegationValueClaims.organizationId, input.organizationId),
							eq(delegationValueClaims.tediId, input.tediId),
							inArray(
								delegationValueClaims.observationId,
								observationIds.slice(
									batchIndex * attestationBatchSize,
									(batchIndex + 1) * attestationBatchSize,
								),
							),
						),
					),
		),
	);
	const valueClaims = valueClaimBatches.flat();
	// Construct the issued-work denominator from every bounded observation, not
	// from the optional value ledger. Starting with claims would let an omitted
	// claim make failed, costly, or merely unvalued work disappear from coverage.
	const referencedWorkItemIds = [
		...new Set(
			observations.flatMap((observation) =>
				observation.workItemId ? [observation.workItemId] : [],
			),
		),
	];
	const verifiedIssuedWorkItemBatches = await Promise.all(
		Array.from(
			{
				length: Math.ceil(referencedWorkItemIds.length / attestationBatchSize),
			},
			(_, batchIndex) =>
				db
					.select({ id: workItems.id })
					.from(workItems)
					.where(
						and(
							eq(workItems.orgId, input.organizationId),
							eq(workItems.disposition, "completed"),
							sql`${workItems.completedAt} IS NOT NULL`,
							sql`NULLIF(TRIM(CAST(${jsonRead(db, workItems.metadata, ["proofCertifiedAt"])} AS TEXT)), '') = ${workItems.completedAt}`,
							or(
								exists(
									db
										.select({ id: workAttempts.id })
										.from(workAttempts)
										.where(
											and(
												eq(workAttempts.orgId, input.organizationId),
												eq(workAttempts.workItemId, workItems.id),
												eq(workAttempts.executorType, "tedi"),
												eq(workAttempts.executorId, input.tediId),
												eq(workAttempts.runtimeState, "finished"),
												eq(workAttempts.finishedAt, workItems.completedAt),
											),
										),
								),
								exists(
									db
										.select({ id: workAttempts.id })
										.from(workAttempts)
										.where(
											and(
												eq(workAttempts.orgId, input.organizationId),
												eq(workAttempts.workItemId, workItems.id),
												eq(workAttempts.executorId, input.tediId),
												eq(workAttempts.runtimeState, "finished"),
												eq(workAttempts.finishedAt, workItems.completedAt),
											),
										),
								),
							),
							inArray(
								workItems.id,
								referencedWorkItemIds.slice(
									batchIndex * attestationBatchSize,
									(batchIndex + 1) * attestationBatchSize,
								),
							),
						),
					),
		),
	);
	const verifiedIssuedWorkItems = verifiedIssuedWorkItemBatches.flat();
	const attestationBatches: AttestationForEvaluation[][] = [];
	for (
		let offset = 0;
		offset < observationIds.length;
		offset += attestationBatchSize
	) {
		attestationBatches.push(
			await db
				.select()
				.from(competencyObservationAttestations)
				.where(
					and(
						eq(
							competencyObservationAttestations.organizationId,
							input.organizationId,
						),
						inArray(
							competencyObservationAttestations.observationId,
							observationIds.slice(offset, offset + attestationBatchSize),
						),
					),
				),
		);
	}
	const attestations =
		attestationBatches.length === 0 ? [] : attestationBatches.flat();
	const [[activeRole], roleHistory] = roles;
	return {
		tediId: input.tediId,
		activeRole: activeRole ?? null,
		roleHistory,
		validatedExperience: evaluateValidatedExperience({
			observations,
			attestations,
			truncated,
		}),
		delegationYield: evaluateDelegationYield({
			observations,
			attestations,
			valueClaims,
			verifiedIssuedWorkItemIds: new Set(
				verifiedIssuedWorkItems.map((workItem) => workItem.id),
			),
			truncated,
		}),
		// An earned grant an owner turned off is not in force, so it reads
		// restricted; the earned row itself is unchanged.
		entrustments: grants.map(({ grant, activity }) => ({
			...grant,
			effectiveStatus:
				grant.status === "active" &&
				(!grant.expiresAt || grant.expiresAt > input.now)
					? removedByOwner.has(grant.activityId)
						? ("restricted" as const)
						: ("active" as const)
					: grant.status === "active"
						? ("expired" as const)
						: grant.status,
			activity,
		})),
		// Only what is in force because an owner turned it on: a permission
		// the tedi also holds through an active earned grant is listed above.
		ownerGrants: grantedSettings.flatMap((setting) => {
			const activity = grantedActivities.find(
				(candidate) => candidate.id === setting.activityId,
			);
			const earnedActive = grants.some(
				({ grant }) =>
					grant.activityId === setting.activityId &&
					grant.status === "active" &&
					(!grant.expiresAt || grant.expiresAt > input.now),
			);
			return activity && !earnedActive
				? [
						{
							activity,
							level: ownerGrantLevel(activity.maximumLevel),
							grantedByUserId: setting.setByUserId,
							grantedAt: setting.updatedAt,
						},
					]
				: [];
		}),
	};
}
