import { ownerGrantLevel } from "@tedix/api-contract/schemas/earned-delegation";
import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/dialect";
import {
	competencyObservationAttestations,
	competencyObservations,
} from "../../schema/competency-observations";
import { delegationValueClaims } from "../../schema/delegation-value-claims";
import type { TediOwnerPermissionRow } from "../../schema/earned-delegation-authority";
import {
	type EntrustableActivityRow,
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

export interface ActiveDelegationEntrustmentProjection {
	grantId: string;
	grantRevision: number;
	decisionId: string;
	activityId: string;
	activityVersion: number;
	expiresAt: string | null;
	level: string;
	tediId: string;
	taskFamily: string;
	riskLevel: string;
	actionPatterns: string[];
	activityToolIds: string[];
	scope: {
		actions: string[];
		toolIds: string[];
		environments: string[];
		spendPermission: "none" | "policy_bound";
		budgetPolicyId: string | null;
		constraints: Record<string, unknown>;
	};
}

/** Where an owner grant applies; dispatch defaults to this environment. */
const OWNER_GRANT_ENVIRONMENTS = ["production"];

/**
 * Load the permissions a tedi may act on now: usable earned-delegation grants,
 * minus those an owner turned off, plus those an owner granted directly. An
 * owner grant covers the whole activity definition in production, with no
 * spending and no expiry, and is identified by its own row and revision.
 *
 * RQB v2 gives every selected field a stable alias and expresses the
 * activity, decision, and optional role constraints as relation filters.
 */
export async function getActiveDelegationEntrustmentProjections(
	db: DbClient,
	input: { organizationId: string; tediIds: string[]; now: string },
): Promise<ActiveDelegationEntrustmentProjection[]> {
	if (input.tediIds.length === 0) return [];
	const earnedRowBatches = Promise.all(
		chunkForBoundParams([...new Set(input.tediIds)], 50).map((tediIds) =>
			db.query.tediEntrustmentGrants.findMany({
				columns: {
					id: true,
					tediId: true,
					revision: true,
					lastDecisionId: true,
					activityVersion: true,
					expiresAt: true,
					level: true,
					scope: true,
					roleAssignmentId: true,
				},
				where: {
					organizationId: input.organizationId,
					tediId: { in: tediIds },
					status: "active",
					activity: {
						status: "active",
						OR: [
							{ organizationId: input.organizationId },
							{ organizationId: { isNull: true } },
						],
					},
					lastDecision: { status: "applied" },
					AND: [
						{
							OR: [
								{ expiresAt: { isNull: true } },
								{ expiresAt: { gt: input.now } },
							],
						},
						{
							OR: [
								{ roleAssignmentId: { isNull: true } },
								{ roleAssignment: { status: "active" } },
							],
						},
					],
				},
				with: {
					activity: {
						columns: {
							id: true,
							version: true,
							taskFamily: true,
							riskLevel: true,
							actionPatterns: true,
							toolIds: true,
						},
					},
				},
			}),
		),
	);
	const tediIds = [...new Set(input.tediIds)];
	const [rowBatches, ownerSettings] = await Promise.all([
		earnedRowBatches,
		listOwnerPermissionSettings(db, {
			organizationId: input.organizationId,
			tediIds,
		}),
	]);
	const pairKey = (tediId: string, activityId: string) =>
		`${tediId}:${activityId}`;
	const removed = new Set(
		ownerSettings
			.filter((setting) => setting.setting === "removed")
			.map((setting) => pairKey(setting.tediId, setting.activityId)),
	);
	const rows = rowBatches.flat();
	const earned = rows.flatMap((row) => {
		if (!row.activity || row.activity.version !== row.activityVersion)
			return [];
		if (row.level !== "autonomous" && row.level !== "delegate") return [];
		if (removed.has(pairKey(row.tediId, row.activity.id))) return [];
		return [
			{
				grantId: row.id,
				grantRevision: row.revision,
				decisionId: row.lastDecisionId,
				activityId: row.activity.id,
				activityVersion: row.activityVersion,
				expiresAt: row.expiresAt,
				level: row.level,
				tediId: row.tediId,
				taskFamily: row.activity.taskFamily,
				riskLevel: row.activity.riskLevel,
				actionPatterns: row.activity.actionPatterns,
				activityToolIds: row.activity.toolIds,
				scope: row.scope,
			},
		];
	});

	const earnedPairs = new Set(
		earned.map((projection) =>
			pairKey(projection.tediId, projection.activityId),
		),
	);
	const granted = ownerSettings.filter(
		(setting) =>
			setting.setting === "granted" &&
			!earnedPairs.has(pairKey(setting.tediId, setting.activityId)),
	);
	if (granted.length === 0) return earned;
	const activityBatches = await Promise.all(
		chunkForBoundParams(
			[...new Set(granted.map((setting) => setting.activityId))],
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
	);
	const activities = new Map(
		activityBatches.flat().map((activity) => [activity.id, activity]),
	);
	return [
		...earned,
		...granted.flatMap((setting) => {
			const activity = activities.get(setting.activityId);
			const projection = activity && ownerGrantProjection(setting, activity);
			return projection ? [projection] : [];
		}),
	];
}

/**
 * The projection an owner's `granted` setting yields for an active activity,
 * or null when the activity's ceiling stops short of autonomous. Dispatch and
 * the private delegation store check share this mapping.
 */
export function ownerGrantProjection(
	setting: Pick<TediOwnerPermissionRow, "id" | "revision" | "tediId">,
	activity: Pick<
		EntrustableActivityRow,
		| "id"
		| "version"
		| "maximumLevel"
		| "taskFamily"
		| "riskLevel"
		| "actionPatterns"
		| "toolIds"
	>,
): ActiveDelegationEntrustmentProjection | null {
	const level = ownerGrantLevel(activity.maximumLevel);
	if (level !== "autonomous") return null;
	return {
		grantId: setting.id,
		grantRevision: setting.revision,
		decisionId: `owner-permission:${setting.id}`,
		activityId: activity.id,
		activityVersion: activity.version,
		expiresAt: null,
		level,
		tediId: setting.tediId,
		taskFamily: activity.taskFamily,
		riskLevel: activity.riskLevel,
		actionPatterns: activity.actionPatterns,
		activityToolIds: activity.toolIds,
		scope: {
			actions: activity.actionPatterns,
			toolIds: activity.toolIds,
			environments: OWNER_GRANT_ENVIRONMENTS,
			spendPermission: "none",
			budgetPolicyId: null,
			constraints: {},
		},
	};
}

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
