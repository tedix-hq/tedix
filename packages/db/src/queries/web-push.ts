import { and, desc, eq, gt, ne, notInArray, sql } from "drizzle-orm";

import type { DbQueryClient } from "../query-client";

import {
	buildUpsertUserConfigStatement,
	upsertUserConfig,
} from "./user-configs";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { userConfigs } from "../schema-pg/tables/organizations";
import { pgTextArray } from "../core-store/pg-sql";

const pushNamespace = (organizationId: string) => `os.push:${organizationId}`;
export async function savePushConfig(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	key: string,
	value: Record<string, JsonValue>,
) {
	return upsertUserConfig(db, {
		userId: scope.userId,
		namespace: pushNamespace(scope.organizationId),
		key,
		value,
	});
}
const PUSH_VISIBILITY_CAP = 20;

export async function savePushVisibility(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	key: `visible:${string}`,
	conversationId: string,
) {
	const namespace = pushNamespace(scope.organizationId);
	const otherVisibilityRows = and(
		eq(userConfigs.userId, scope.userId),
		eq(userConfigs.namespace, namespace),
		sql`translate(${userConfigs.key}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${"visible:%"}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
		ne(userConfigs.key, key),
	);
	const newestOtherKeys = db
		.select({ key: userConfigs.key })
		.from(userConfigs)
		.where(otherVisibilityRows)
		.orderBy(
			sql`${userConfigs.updatedAt} DESC NULLS LAST`,
			desc(userConfigs.key),
		)
		.limit(PUSH_VISIBILITY_CAP - 1);

	await db.batch([
		db
			.delete(userConfigs)
			.where(
				and(otherVisibilityRows, notInArray(userConfigs.key, newestOtherKeys)),
			),
		buildUpsertUserConfigStatement(db, {
			userId: scope.userId,
			namespace,
			key,
			value: { conversationId },
		}),
	]);
}
export async function listPushConfigs(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	prefix: string,
) {
	return db
		.select()
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, pushNamespace(scope.organizationId)),
				sql`translate(${userConfigs.key}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${`${prefix}%`}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
			),
		)
		.limit(100);
}
// Newest first, so a caller can keep the most recently registered devices.
export async function listPushSubscriptionKeys(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
) {
	return db
		.select({
			key: userConfigs.key,
			createdAt: userConfigs.createdAt,
			updatedAt: userConfigs.updatedAt,
		})
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, pushNamespace(scope.organizationId)),
				sql`translate(${userConfigs.key}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${"subscription:%"}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
			),
		)
		.orderBy(
			sql`${userConfigs.updatedAt} DESC NULLS LAST`,
			desc(userConfigs.key),
		)
		.limit(100);
}
export async function deletePushConfigs(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	keys: string[],
) {
	if (!keys.length) return;

	await db
		.delete(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, pushNamespace(scope.organizationId)),
				sql`${userConfigs.key} = ANY(${pgTextArray(keys)}::text[])`,
			),
		);
}
export async function deletePushConfig(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	key: string,
) {
	await db
		.delete(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, pushNamespace(scope.organizationId)),
				eq(userConfigs.key, key),
			),
		);
}
export async function hasVisiblePushConversation(
	db: DbQueryClient,
	scope: { organizationId: string; userId: string },
	conversationId: string,
	now: number,
) {
	const rows = await db
		.select({ value: userConfigs.value })
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, pushNamespace(scope.organizationId)),
				sql`translate(${userConfigs.key}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${"visible:%"}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
				gt(userConfigs.updatedAt, new Date(now - 60_000).toISOString()),
			),
		)
		.limit(100);
	return rows.some((row) => row.value.conversationId === conversationId);
}
