import { userConfigs } from "../schema-pg/tables/organizations";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { UserConfig } from "../schema/user-configs";
import { pgTextArray } from "../core-store/pg-sql";

export async function getUserConfig(
	db: DbQueryClient,
	input: { userId: string; namespace: string; key: string },
): Promise<UserConfig | null> {
	const rows = await buildUserConfigStatement(db, input);
	return rows[0] ?? null;
}

export function buildUserConfigStatement(
	db: DbQueryClient,
	input: { userId: string; namespace: string; key: string },
) {
	return db
		.select()
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, input.userId),
				eq(userConfigs.namespace, input.namespace),
				eq(userConfigs.key, input.key),
			),
		)
		.limit(1);
}

/** Read a bounded set of keys in one namespace for one user in one statement. */
export async function listUserConfigsByKeys(
	db: DbQueryClient,
	input: { userId: string; namespace: string; keys: readonly string[] },
): Promise<UserConfig[]> {
	const uniqueKeys = [...new Set(input.keys.filter(Boolean))];
	if (!uniqueKeys.length) return [];
	return db
		.select()
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, input.userId),
				eq(userConfigs.namespace, input.namespace),
				sql`${userConfigs.key} = ANY(${pgTextArray(uniqueKeys)}::text[])`,
			),
		);
}

/** List one user's values inside a single application-owned namespace. */
export async function listUserConfigs(
	db: DbQueryClient,
	input: { userId: string; namespace: string; limit?: number },
): Promise<UserConfig[]> {
	return db
		.select()
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, input.userId),
				eq(userConfigs.namespace, input.namespace),
			),
		)
		.orderBy(asc(userConfigs.key))
		.limit(Math.min(Math.max(input.limit ?? 100, 1), 500));
}

export function buildUpsertUserConfigStatement(
	db: DbQueryClient,
	input: {
		userId: string;
		namespace: string;
		key: string;
		value: Record<string, JsonValue>;
	},
	valueOnConflict:
		| Record<string, JsonValue>
		| ReturnType<typeof sql> = input.value,
	/** Leave an existing row alone unless this holds. */
	updateWhen?: ReturnType<typeof sql>,
) {
	const now = new Date().toISOString();
	return db
		.insert(userConfigs)
		.values({
			id: crypto.randomUUID(),
			userId: input.userId,
			namespace: input.namespace,
			key: input.key,
			value: input.value,
			revision: 1,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [userConfigs.userId, userConfigs.namespace, userConfigs.key],
			set: {
				value: valueOnConflict,
				revision: sql`${userConfigs.revision} + 1`,
				updatedAt: now,
			},
			setWhere: updateWhen,
		});
}

export async function upsertUserConfig(
	db: DbQueryClient,
	input: UserConfigKey & { value: Record<string, JsonValue> },
): Promise<UserConfig> {
	// RETURNING, not a read-back: a concurrent delete of the same key (the OS
	// clears a push visibility lease while renewing it) can land between the
	// write and a second SELECT, which then finds no row.
	return requireSavedUserConfig(
		await buildUpsertUserConfigStatement(db, input).returning(),
		input,
	);
}

/** Update only the provided fields so independent writes cannot overwrite each other. */
export async function mergeUserConfig(
	db: DbQueryClient,
	input: UserConfigKey & { value: Record<string, JsonValue> },
): Promise<UserConfig> {
	return requireSavedUserConfig(
		await buildUpsertUserConfigStatement(
			db,
			input,
			sql`${userConfigs.value} || excluded.value`,
		).returning(),
		input,
	);
}

function requireSavedUserConfig([saved]: UserConfig[], input: UserConfigKey) {
	if (!saved) {
		throw new Error(
			`Failed to upsert user config: ${input.userId}/${input.namespace}/${input.key}`,
		);
	}
	return saved;
}

export interface UserConfigKey {
	userId: string;
	namespace: string;
	key: string;
}

export type PutUserConfigResult =
	| { ok: true; row: UserConfig }
	| { ok: false; reason: "revision_conflict"; currentRevision: number | null };

/**
 * Replace a config value under an optimistic-concurrency guard.
 *
 * `expectedRevision` is the revision the caller read. `0` means "I read no
 * stored row" and is the only value that may create one: any other expectation
 * takes the UPDATE path, which cannot insert. That split is what makes the CAS
 * honest — an unconditional upsert would happily CREATE a row for a caller who
 * claimed to be updating revision 5, silently resurrecting deleted state.
 */
export async function putUserConfig(
	db: DbQueryClient,
	input: UserConfigKey & {
		value: Record<string, JsonValue>;
		expectedRevision: number;
	},
): Promise<PutUserConfigResult> {
	const now = new Date().toISOString();
	const rows =
		input.expectedRevision === 0
			? await db
					.insert(userConfigs)
					.values({
						id: crypto.randomUUID(),
						userId: input.userId,
						namespace: input.namespace,
						key: input.key,
						value: input.value,
						revision: 1,
						createdAt: now,
						updatedAt: now,
					})
					.onConflictDoNothing({
						target: [
							userConfigs.userId,
							userConfigs.namespace,
							userConfigs.key,
						],
					})
					.returning()
			: await db
					.update(userConfigs)
					.set({
						value: input.value,
						revision: sql`${userConfigs.revision} + 1`,
						updatedAt: now,
					})
					.where(
						and(
							eq(userConfigs.userId, input.userId),
							eq(userConfigs.namespace, input.namespace),
							eq(userConfigs.key, input.key),
							eq(userConfigs.revision, input.expectedRevision),
						),
					)
					.returning();

	const row = rows[0];
	if (row) return { ok: true, row };

	const current = await getUserConfig(db, {
		userId: input.userId,
		namespace: input.namespace,
		key: input.key,
	});
	return {
		ok: false,
		reason: "revision_conflict",
		currentRevision: current?.revision ?? null,
	};
}
