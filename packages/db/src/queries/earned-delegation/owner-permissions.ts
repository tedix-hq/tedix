import {
	ENTRUSTMENT_LEVELS,
	type EntrustmentLevel,
	type OwnerPermissionSetting,
	ownerGrantLevel,
} from "@tedix/api-contract/schemas/earned-delegation";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	tediEntrustmentGrants,
	tediOwnerPermissions,
	entrustableActivities,
} from "../../schema-pg/tables/evaluations";
import type {
	TediEntrustmentRow,
	TediOwnerPermissionRow,
} from "../../schema/earned-delegation-entrustments";
import type { EntrustableActivityRow } from "../../schema/earned-delegation-roles";
import { chunkForBoundParams } from "../../utils/batch";
import { buildInsertAuditEventStatement } from "../audit/write";
import {
	EarnedDelegationError,
	type EntrustmentStatus,
	effectiveGrantStatus,
	requireScopedTedi,
} from "./authority-policy";

export interface TediPermissionResult {
	activity: Pick<
		EntrustableActivityRow,
		| "id"
		| "key"
		| "name"
		| "description"
		| "taskFamily"
		| "riskLevel"
		| "maximumLevel"
	>;
	enabled: boolean;
	source: "earned" | "granted" | null;
	level: EntrustmentLevel | null;
	earned: {
		level: EntrustmentLevel;
		status: EntrustmentStatus;
		expiresAt: string | null;
	} | null;
	ownerSetting: {
		setting: OwnerPermissionSetting;
		setByUserId: string;
		updatedAt: string;
	} | null;
}

/**
 * The one rule for what is in force: an owner's `removed` turns the permission
 * off, an active earned grant or an owner's `granted` turns it on, and nothing
 * else does. Total over every combination, so a toggle racing an evidence
 * decision still lands in a defined state.
 */
function resolveTediPermission(input: {
	activity: EntrustableActivityRow;
	grant: TediEntrustmentRow | null;
	setting: TediOwnerPermissionRow | null;
	now: string;
}): TediPermissionResult {
	const { activity, grant, setting } = input;
	const earnedStatus = grant ? effectiveGrantStatus(grant, input.now) : null;
	const earnedActive = earnedStatus === "active";
	const granted = setting?.setting === "granted";
	const enabled = setting?.setting !== "removed" && (earnedActive || granted);
	const grantedLevel = ownerGrantLevel(activity.maximumLevel);
	const level = !enabled
		? null
		: earnedActive && grant
			? granted &&
				ENTRUSTMENT_LEVELS.indexOf(grantedLevel) >
					ENTRUSTMENT_LEVELS.indexOf(grant.level)
				? grantedLevel
				: grant.level
			: grantedLevel;
	return {
		activity: {
			id: activity.id,
			key: activity.key,
			name: activity.name,
			description: activity.description,
			taskFamily: activity.taskFamily,
			riskLevel: activity.riskLevel,
			maximumLevel: activity.maximumLevel,
		},
		enabled,
		source: !enabled ? null : earnedActive ? "earned" : "granted",
		level,
		earned:
			grant && earnedStatus
				? {
						level: grant.level,
						status: earnedStatus,
						expiresAt: grant.expiresAt,
					}
				: null,
		ownerSetting: setting
			? {
					setting: setting.setting,
					setByUserId: setting.setByUserId,
					updatedAt: setting.updatedAt,
				}
			: null,
	};
}

/** Owner settings for many tedis, for the dispatch and profile reads. */
export async function listOwnerPermissionSettings(
	db: DbClient,
	input: { organizationId: string; tediIds: string[] },
): Promise<TediOwnerPermissionRow[]> {
	if (input.tediIds.length === 0) return [];
	const batches = await Promise.all(
		chunkForBoundParams([...new Set(input.tediIds)], 50).map((tediIds) =>
			db
				.select()
				.from(tediOwnerPermissions)
				.where(
					and(
						eq(tediOwnerPermissions.organizationId, input.organizationId),
						inArray(tediOwnerPermissions.tediId, tediIds),
					),
				),
		),
	);
	return batches.flat();
}

function activeActivityScope(organizationId: string) {
	return and(
		eq(entrustableActivities.status, "active"),
		or(
			eq(entrustableActivities.organizationId, organizationId),
			isNull(entrustableActivities.organizationId),
		),
	);
}

/**
 * The first active activity, by id, that an owner grant makes autonomous for
 * this organization. The private delegation store check uses it as a fixture.
 */
export async function getOwnerGrantableActivity(
	db: DbClient,
	organizationId: string,
): Promise<EntrustableActivityRow | null> {
	// One read per partial head index, as listTediPermissions does.
	const activeHead = sql`${entrustableActivities.status} = 'active'`;
	const [organizationActivities, platformActivities] = await Promise.all([
		db
			.select()
			.from(entrustableActivities)
			.where(
				and(
					eq(entrustableActivities.organizationId, organizationId),
					activeHead,
				),
			),
		db
			.select()
			.from(entrustableActivities)
			.where(and(isNull(entrustableActivities.organizationId), activeHead)),
	]);
	return (
		[...organizationActivities, ...platformActivities]
			.filter(
				(activity) => ownerGrantLevel(activity.maximumLevel) === "autonomous",
			)
			.sort((left, right) => left.id.localeCompare(right.id))[0] ?? null
	);
}

/** Every permission the organization can give this tedi, with its state. */
export async function listTediPermissions(
	db: DbClient,
	input: { organizationId: string; tediId: string; now: string },
): Promise<TediPermissionResult[]> {
	await requireScopedTedi(db, input.organizationId, input.tediId);
	// Two reads, one per partial head index (organization and platform). The
	// status literal must match the index predicate for SQLite to use it.
	const activeHead = sql`${entrustableActivities.status} = 'active'`;
	const [organizationActivities, platformActivities, grants, settings] =
		await Promise.all([
			db
				.select()
				.from(entrustableActivities)
				.where(
					and(
						eq(entrustableActivities.organizationId, input.organizationId),
						activeHead,
					),
				),
			db
				.select()
				.from(entrustableActivities)
				.where(and(isNull(entrustableActivities.organizationId), activeHead)),
			db
				.select()
				.from(tediEntrustmentGrants)
				.where(
					and(
						eq(tediEntrustmentGrants.organizationId, input.organizationId),
						eq(tediEntrustmentGrants.tediId, input.tediId),
					),
				),
			listOwnerPermissionSettings(db, {
				organizationId: input.organizationId,
				tediIds: [input.tediId],
			}),
		]);
	const activities = [...organizationActivities, ...platformActivities].sort(
		(left, right) =>
			left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
	);
	const grantByActivity = new Map(
		grants.map((grant) => [grant.activityId, grant]),
	);
	const settingByActivity = new Map(
		settings.map((setting) => [setting.activityId, setting]),
	);
	return activities.map((activity) =>
		resolveTediPermission({
			activity,
			grant: grantByActivity.get(activity.id) ?? null,
			setting: settingByActivity.get(activity.id) ?? null,
			now: input.now,
		}),
	);
}

/**
 * Turn one permission on or off as an owner. The earned grant is never
 * written: turning off an earned permission records `removed`, turning on an
 * unearned one records `granted`, and returning to what the evidence already
 * says clears the setting. The setting and its audit event land in one batch.
 * A call that changes nothing writes nothing.
 */
export async function setTediOwnerPermission(
	db: DbClient,
	input: {
		organizationId: string;
		tediId: string;
		activityId: string;
		enabled: boolean;
		setByUserId: string;
		now: string;
		ipAddress?: string | null;
		userAgent?: string | null;
	},
): Promise<{ permission: TediPermissionResult; changed: boolean }> {
	await requireScopedTedi(db, input.organizationId, input.tediId);
	const settingScope = and(
		eq(tediOwnerPermissions.organizationId, input.organizationId),
		eq(tediOwnerPermissions.tediId, input.tediId),
		eq(tediOwnerPermissions.activityId, input.activityId),
	);
	const [activities, grants, settings] = await Promise.all([
		db
			.select()
			.from(entrustableActivities)
			.where(
				and(
					eq(entrustableActivities.id, input.activityId),
					activeActivityScope(input.organizationId),
				),
			)
			.limit(1),
		db
			.select()
			.from(tediEntrustmentGrants)
			.where(
				and(
					eq(tediEntrustmentGrants.organizationId, input.organizationId),
					eq(tediEntrustmentGrants.tediId, input.tediId),
					eq(tediEntrustmentGrants.activityId, input.activityId),
				),
			)
			.limit(1),
		db.select().from(tediOwnerPermissions).where(settingScope).limit(1),
	]);
	const activity = activities[0];
	if (!activity) {
		throw new EarnedDelegationError(
			"not_found",
			"Permission not found or no longer active",
		);
	}
	const grant = grants[0] ?? null;
	const before = settings[0] ?? null;
	const current = resolveTediPermission({
		activity,
		grant,
		setting: before,
		now: input.now,
	});
	const earnedActive = current.earned?.status === "active";
	const previous = before?.setting ?? null;
	const next: OwnerPermissionSetting | null = input.enabled
		? earnedActive
			? previous === "removed"
				? null
				: previous
			: "granted"
		: earnedActive
			? "removed"
			: null;
	if (next === previous) return { permission: current, changed: false };

	const write = next
		? db
				.insert(tediOwnerPermissions)
				.values({
					organizationId: input.organizationId,
					tediId: input.tediId,
					activityId: input.activityId,
					setting: next,
					revision: 1,
					setByUserId: input.setByUserId,
					createdAt: input.now,
					updatedAt: input.now,
				})
				.onConflictDoUpdate({
					target: [
						tediOwnerPermissions.tediId,
						tediOwnerPermissions.activityId,
					],
					set: {
						setting: next,
						revision: sql`${tediOwnerPermissions.revision} + 1`,
						setByUserId: input.setByUserId,
						updatedAt: input.now,
					},
				})
		: db.delete(tediOwnerPermissions).where(settingScope);
	const audit = buildInsertAuditEventStatement(db, {
		organizationId: input.organizationId,
		actorId: input.setByUserId,
		actorType: "user",
		action: input.enabled
			? "tedi.permission.turned_on"
			: "tedi.permission.turned_off",
		resourceType: "tedi",
		resourceId: input.tediId,
		metadata: {
			activityId: activity.id,
			activityKey: activity.key,
			activityName: activity.name,
			activityVersion: activity.version,
			riskLevel: activity.riskLevel,
			previousOwnerSetting: previous,
			ownerSetting: next,
			earnedStatus: current.earned?.status ?? null,
			earnedLevel: current.earned?.level ?? null,
			enabledBefore: current.enabled,
			enabledAfter: input.enabled,
		},
		ipAddress: input.ipAddress,
		userAgent: input.userAgent,
		occurredAt: new Date(input.now),
	});
	await db.batch([write, audit.statement]);

	const after = await db
		.select()
		.from(tediOwnerPermissions)
		.where(settingScope)
		.limit(1);
	return {
		permission: resolveTediPermission({
			activity,
			grant,
			setting: after[0] ?? null,
			now: input.now,
		}),
		changed: true,
	};
}
