import { ownerGrantLevel } from "@tedix/api-contract/schemas/earned-delegation";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { TediOwnerPermissionRow } from "../../schema/earned-delegation-entrustments";
import { entrustableActivities } from "../../schema-pg/tables/evaluations";
import type { EntrustableActivityRow } from "../../schema/earned-delegation-roles";
import { chunkForBoundParams } from "../../utils/batch";
import { listOwnerPermissionSettings } from "./owner-permissions";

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
