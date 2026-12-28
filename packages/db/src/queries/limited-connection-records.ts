import { and, eq, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { userConfigs } from "../schema-pg/tables/organizations";
import { buildUpsertUserConfigStatement, getUserConfig } from "./user-configs";

/**
 * Connected accounts whose last check found a permission missing: a named
 * account by its ID, an unnamed one by its provider. Kept apart from the
 * recorded problems, because such an account still works for the rest and
 * nothing that uses it may stop.
 */
const personalKey = (userId: string) => ({
	userId,
	namespace: "connections.limited",
	key: "account",
});
const path = ["limitedConnections"];

export async function readLimitedPersonalConnections(
	db: DbQueryClient,
	userId: string,
): Promise<Set<string>> {
	const value = (await getUserConfig(db, personalKey(userId)))?.value;
	return new Set(Object.keys((value?.accounts ?? {}) as object));
}

/** Save which of the checked accounts lack a permission; others stay as recorded. */
export async function recordLimitedConnections(
	db: DbQueryClient,
	owner: { userId: string } | { organizationId: string },
	checked: ReadonlyMap<string, boolean>,
) {
	if (!checked.size) return;
	const limited = Object.fromEntries(
		[...checked].filter(([, missing]) => missing),
	);
	const update = (stored: ReturnType<typeof jsonRead>) => {
		const current = sql`coalesce(${stored}, '{}'::jsonb)`;
		const next = sql`((${current} - ${pgTextArray([...checked.keys()])}::text[]) || ${jsonParameter(limited)})`;
		return { next, changed: sql`${current} IS DISTINCT FROM ${next}` };
	};
	if ("organizationId" in owner) {
		const { next, changed } = update(
			jsonRead(organizations.metadata, path, "json"),
		);
		await db
			.update(organizations)
			.set({
				metadata: sql`jsonb_set(coalesce(${organizations.metadata}, '{}'::jsonb), ${pgTextArray(path)}::text[], ${next})`,
			})
			.where(and(eq(organizations.id, owner.organizationId), changed));
		return;
	}
	const key = personalKey(owner.userId);
	const { next, changed } = update(
		jsonRead(userConfigs.value, ["accounts"], "json"),
	);
	const value = sql`jsonb_build_object('accounts', ${next})`;
	if (Object.keys(limited).length) {
		await buildUpsertUserConfigStatement(
			db,
			{ ...key, value: { accounts: limited } },
			value,
			changed,
		);
		return;
	}
	// Nothing is missing, so a person without a record needs none.
	await db
		.update(userConfigs)
		.set({
			value,
			revision: sql`${userConfigs.revision} + 1`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(userConfigs.userId, key.userId),
				eq(userConfigs.namespace, key.namespace),
				eq(userConfigs.key, key.key),
				changed,
			),
		);
}
