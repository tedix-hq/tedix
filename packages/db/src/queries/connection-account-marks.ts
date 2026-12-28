import { and, eq, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { userConfigs } from "../schema-pg/tables/organizations";
import { buildUpsertUserConfigStatement, getUserConfig } from "./user-configs";

/**
 * What Tedix noticed about connected accounts, a named account by its ID and an
 * unnamed one by its provider: `limited`, the last check found a permission
 * missing; `refused`, the provider no longer accepts it. Kept apart from the
 * recorded problems, because those stop what uses the account, and only a call
 * can show that a limited or refused account works.
 */
export interface AccountMarks {
	limited: true;
	/** Since when, and whether the organization's owner was told. */
	refused: { since: string; told?: true };
}
export type AccountMarkKind = keyof AccountMarks;
export type AccountOwner = { userId: string } | { organizationId: string };

const field = {
	limited: "limitedConnections",
	refused: "refusedConnections",
} as const;
const personalKey = (kind: AccountMarkKind, userId: string) => ({
	userId,
	namespace: `connections.${kind}`,
	key: "account",
});

export async function readAccountMarks<K extends AccountMarkKind>(
	db: DbQueryClient,
	kind: K,
	owner: AccountOwner,
): Promise<Map<string, AccountMarks[K]>> {
	let accounts: unknown;
	if ("userId" in owner)
		accounts = (await getUserConfig(db, personalKey(kind, owner.userId)))?.value
			.accounts;
	else
		[{ accounts } = { accounts: null }] = await db
			.select({
				accounts: sql<unknown>`${jsonRead(organizations.metadata, [field[kind]], "json")}`,
			})
			.from(organizations)
			.where(eq(organizations.id, owner.organizationId))
			.limit(1);
	return new Map(
		Object.entries((accounts ?? {}) as Record<string, AccountMarks[K]>),
	);
}

/**
 * Save the mark of each account seen, null for none; others stay as recorded.
 * For an organization, returns whether this call changed the record.
 */
export async function recordAccountMarks<K extends AccountMarkKind>(
	db: DbQueryClient,
	kind: K,
	owner: AccountOwner,
	seen: ReadonlyMap<string, AccountMarks[K] | null>,
): Promise<boolean> {
	if (!seen.size) return false;
	const marked = Object.fromEntries([...seen].filter(([, mark]) => mark));
	const update = (stored: ReturnType<typeof jsonRead>) => {
		const current = sql`coalesce(${stored}, '{}'::jsonb)`;
		const next = sql`((${current} - ${pgTextArray([...seen.keys()])}::text[]) || ${jsonParameter(marked)})`;
		return { next, changed: sql`${current} IS DISTINCT FROM ${next}` };
	};
	if ("organizationId" in owner) {
		const path = [field[kind]];
		const { next, changed } = update(
			jsonRead(organizations.metadata, path, "json"),
		);
		const rows = await db
			.update(organizations)
			.set({
				metadata: sql`jsonb_set(coalesce(${organizations.metadata}, '{}'::jsonb), ${pgTextArray(path)}::text[], ${next})`,
			})
			.where(and(eq(organizations.id, owner.organizationId), changed))
			.returning({ id: organizations.id });
		return rows.length > 0;
	}
	const key = personalKey(kind, owner.userId);
	const { next, changed } = update(
		jsonRead(userConfigs.value, ["accounts"], "json"),
	);
	const value = sql`jsonb_build_object('accounts', ${next})`;
	if (Object.keys(marked).length) {
		await buildUpsertUserConfigStatement(
			db,
			{ ...key, value: { accounts: marked } },
			value,
			changed,
		);
		return true;
	}
	// Nothing is marked, so a person without a record needs none.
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
	return true;
}
