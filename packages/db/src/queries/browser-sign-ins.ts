import { isMemberSubject } from "./member-subject";
import {
	and,
	desc,
	eq,
	exists,
	gt,
	lte,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { organizationMembers } from "../schema-pg/tables/access";
import {
	browserSignIns,
	browserSignInTedis,
} from "../schema-pg/tables/sign-ins";
import { tedis } from "../schema-pg/tables/tedis";

/** One person's sign-in to one site in one organization. */
export interface BrowserSignInOwner {
	organizationId: string;
	userId: string;
	site: string;
}

const owned = (owner: BrowserSignInOwner) =>
	and(
		eq(browserSignIns.organizationId, owner.organizationId),
		eq(browserSignIns.userId, owner.userId),
		eq(browserSignIns.site, owner.site),
	);

const activeMember = (db: DbQueryClient) =>
	db
		.select({ one: sql`1` })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, browserSignIns.organizationId),
				isMemberSubject(organizationMembers.userId, browserSignIns.userId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		);

/**
 * The kept sign-in, while its owner is still an active member and it has not
 * expired. `tediId` also requires that the owner lets that tedi use it.
 */
export async function getUsableBrowserSignIn(
	db: DbQueryClient,
	input: BrowserSignInOwner & { now: string; tediId?: string },
) {
	const [row] = await db
		.select({
			id: browserSignIns.id,
			site: browserSignIns.site,
			encryptedState: browserSignIns.encryptedState,
			keptAt: browserSignIns.keptAt,
		})
		.from(browserSignIns)
		.where(
			and(
				owned(input),
				gt(browserSignIns.expiresAt, input.now),
				sql`exists ${activeMember(db)}`,
				input.tediId === undefined
					? undefined
					: sql`exists ${db
							.select({ one: sql`1` })
							.from(browserSignInTedis)
							.innerJoin(tedis, eq(tedis.id, browserSignInTedis.tediId))
							.where(
								and(
									eq(browserSignInTedis.signInId, browserSignIns.id),
									eq(browserSignInTedis.tediId, input.tediId),
									eq(tedis.organizationId, input.organizationId),
								),
							)}`,
			),
		)
		.limit(1);
	return row;
}

/** The sites this person lets this tedi open signed in. */
export async function listBrowserSignInSitesForTedi(
	db: DbQueryClient,
	input: {
		organizationId: string;
		userId: string;
		tediId: string;
		now: string;
	},
): Promise<string[]> {
	const rows = await db
		.select({ site: browserSignIns.site })
		.from(browserSignIns)
		.innerJoin(
			browserSignInTedis,
			eq(browserSignInTedis.signInId, browserSignIns.id),
		)
		.where(
			and(
				eq(browserSignIns.organizationId, input.organizationId),
				eq(browserSignIns.userId, input.userId),
				eq(browserSignInTedis.tediId, input.tediId),
				gt(browserSignIns.expiresAt, input.now),
				sql`exists ${activeMember(db)}`,
			),
		)
		.orderBy(browserSignIns.site)
		.limit(50);
	return rows.map((row) => row.site);
}

/**
 * Keep or replace a sign-in. `tedi` sets whether that one tedi may use it;
 * the person's choices for other tedis stay.
 */
export async function keepBrowserSignIn(
	db: DbQueryClient,
	input: BrowserSignInOwner & {
		encryptedState: string;
		now: string;
		expiresAt: string;
		tedi: { id: string; allowed: boolean };
	},
): Promise<void> {
	const signInId = db
		.select({ id: browserSignIns.id })
		.from(browserSignIns)
		.where(owned(input));
	const keep = db
		.insert(browserSignIns)
		.values({
			id: crypto.randomUUID(),
			organizationId: input.organizationId,
			userId: input.userId,
			site: input.site,
			encryptedState: input.encryptedState,
			createdAt: input.now,
			keptAt: input.now,
			expiresAt: input.expiresAt,
		})
		.onConflictDoUpdate({
			target: [
				browserSignIns.organizationId,
				browserSignIns.userId,
				browserSignIns.site,
			],
			set: {
				encryptedState: input.encryptedState,
				keptAt: input.now,
				expiresAt: input.expiresAt,
			},
		});
	await db.batch([
		keep,
		input.tedi.allowed
			? db
					.insert(browserSignInTedis)
					.select(
						db
							.select({
								signInId: sql<string>`${browserSignIns.id}`.as("sign_in_id"),
								tediId: sql<string>`${tedis.id}`.as("tedi_id"),
								createdAt: sql<string>`${input.now}`.as("created_at"),
							})
							.from(browserSignIns)
							.innerJoin(
								tedis,
								and(
									eq(tedis.id, input.tedi.id),
									eq(tedis.organizationId, input.organizationId),
								),
							)
							.where(owned(input)),
					)
					.onConflictDoNothing()
			: db
					.delete(browserSignInTedis)
					.where(
						and(
							eq(browserSignInTedis.signInId, signInId),
							eq(browserSignInTedis.tediId, input.tedi.id),
						),
					),
	]);
}

/**
 * Record a use before touching the site, conditional on the sign-in still being usable.
 */
export async function recordBrowserSignInUse(
	db: DbQueryClient,
	input: { id: string; keptAt: string; tediId: string; now: string },
): Promise<boolean> {
	const rows = await db
		.update(browserSignIns)
		.set({ lastUsedAt: input.now, lastUsedTediId: input.tediId })
		.where(
			and(
				eq(browserSignIns.id, input.id),
				eq(browserSignIns.keptAt, input.keptAt),
				gt(browserSignIns.expiresAt, input.now),
				exists(activeMember(db)),
				sql`exists ${db
					.select({ one: sql`1` })
					.from(browserSignInTedis)
					.where(
						and(
							eq(browserSignInTedis.signInId, browserSignIns.id),
							eq(browserSignInTedis.tediId, input.tediId),
						),
					)}`,
			),
		)
		.returning({ id: browserSignIns.id });
	return rows.length > 0;
}

/**
 * Save the cookies a site renewed. Updates the row that was opened and only
 * while it still holds the state it was opened with, so it can neither bring
 * back a removed sign-in nor overwrite one the person has kept again.
 */
export async function renewBrowserSignInState(
	db: DbQueryClient,
	input: { id: string; previousState: string; encryptedState: string },
): Promise<boolean> {
	const rows = await db
		.update(browserSignIns)
		.set({ encryptedState: input.encryptedState })
		.where(
			and(
				eq(browserSignIns.id, input.id),
				eq(browserSignIns.encryptedState, input.previousState),
			),
		)
		.returning({ id: browserSignIns.id });
	return rows.length > 0;
}

/** The person's kept sign-ins with the tedis they allow. Never the state. */
export async function listBrowserSignIns(
	db: DbQueryClient,
	input: { organizationId: string; userId: string; now: string },
) {
	const mine = and(
		eq(browserSignIns.organizationId, input.organizationId),
		eq(browserSignIns.userId, input.userId),
		gt(browserSignIns.expiresAt, input.now),
	);
	const [rows, allowed] = await db.batch([
		db
			.select({
				id: browserSignIns.id,
				site: browserSignIns.site,
				keptAt: browserSignIns.keptAt,
				expiresAt: browserSignIns.expiresAt,
				lastUsedAt: browserSignIns.lastUsedAt,
				lastUsedTediName: tedis.name,
			})
			.from(browserSignIns)
			.leftJoin(tedis, eq(tedis.id, browserSignIns.lastUsedTediId))
			.where(mine)
			.orderBy(desc(browserSignIns.keptAt), browserSignIns.id)
			.limit(200),
		db
			.select({
				signInId: browserSignInTedis.signInId,
				tediId: browserSignInTedis.tediId,
				tediName: tedis.name,
			})
			.from(browserSignInTedis)
			.innerJoin(
				browserSignIns,
				eq(browserSignIns.id, browserSignInTedis.signInId),
			)
			.innerJoin(tedis, eq(tedis.id, browserSignInTedis.tediId))
			.where(mine)
			.orderBy(tedis.name)
			.limit(1_000),
	]);
	return rows.map((row) => ({
		...row,
		tedis: allowed
			.filter((tedi) => tedi.signInId === row.id)
			.map((tedi) => ({ id: tedi.tediId, name: tedi.tediName })),
	}));
}

/** Stop one tedi using a sign-in. Only its owner's row matches. */
export async function stopBrowserSignInTedi(
	db: DbQueryClient,
	input: {
		organizationId: string;
		userId: string;
		id: string;
		tediId: string;
	},
): Promise<boolean> {
	const rows = await db
		.delete(browserSignInTedis)
		.where(
			and(
				eq(browserSignInTedis.tediId, input.tediId),
				eq(
					browserSignInTedis.signInId,
					db
						.select({ id: browserSignIns.id })
						.from(browserSignIns)
						.where(
							and(
								eq(browserSignIns.id, input.id),
								eq(browserSignIns.organizationId, input.organizationId),
								eq(browserSignIns.userId, input.userId),
							),
						),
				),
			),
		)
		.returning({ signInId: browserSignInTedis.signInId });
	return rows.length > 0;
}

/** Delete a kept sign-in and its stored cookies. Only its owner's row matches. */
export async function removeBrowserSignIn(
	db: DbQueryClient,
	input: { organizationId: string; userId: string; id: string },
): Promise<boolean> {
	const rows = await db
		.delete(browserSignIns)
		.where(
			and(
				eq(browserSignIns.id, input.id),
				eq(browserSignIns.organizationId, input.organizationId),
				eq(browserSignIns.userId, input.userId),
			),
		)
		.returning({ id: browserSignIns.id });
	return rows.length > 0;
}

/** Delete sign-ins that expired or whose owner is no longer an active member. */
export async function pruneBrowserSignIns(
	db: DbQueryClient,
	now: string,
): Promise<number> {
	const rows = await db
		.delete(browserSignIns)
		.where(or(lte(browserSignIns.expiresAt, now), notExists(activeMember(db))))
		.returning({ id: browserSignIns.id });
	return rows.length;
}
