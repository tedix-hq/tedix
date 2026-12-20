import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	osShareEmailCodes as d1OsShareEmailCodes,
	osShareLinks as d1OsShareLinks,
} from "../schema/os-shares";

export async function reserveOsShareEmailCode(
	db: DbQueryClient,
	params: typeof d1OsShareEmailCodes.$inferInsert & { windowStart: string },
): Promise<boolean> {
	const osShareEmailCodes = coreTable(db, d1OsShareEmailCodes);
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const { windowStart, ...code } = params;
	const reserve = db
		.insert(osShareEmailCodes)
		.select(
			db
				.select({
					id: sql<string>`${code.id}`.as("id"),
					shareLinkId: sql<string>`${code.shareLinkId}`.as("share_link_id"),
					email: sql<string>`${code.email}`.as("email"),
					codeHash: sql<string>`${code.codeHash}`.as("code_hash"),
					ipHash: sql<string>`${code.ipHash}`.as("ip_hash"),
					createdAt: sql<string>`${code.createdAt}`.as("created_at"),
					expiresAt: sql<string>`${code.expiresAt}`.as("expires_at"),
					attempts: sql<number>`0`.as("attempts"),
					consumedAt: sql<string | null>`null`.as("consumed_at"),
				})
				.from(osShareLinks)
				.where(
					and(
						eq(osShareLinks.id, code.shareLinkId),
						eq(osShareLinks.access, "invited"),
						isNull(osShareLinks.revokedAt),
						isNull(osShareLinks.disabledAt),
						sql`(${osShareLinks.expiresAt} is null or ${osShareLinks.expiresAt} > ${code.createdAt})`,
						sql`(select count(*) from ${osShareEmailCodes} where share_link_id = ${code.shareLinkId} and email = ${code.email} and created_at > ${windowStart}) < 3`,
						sql`(select count(*) from ${osShareEmailCodes} where ip_hash = ${code.ipHash} and created_at > ${windowStart}) < 20`,
					),
				),
		)
		.returning({ id: osShareEmailCodes.id });
	// D1 serializes writers. Postgres needs transaction-held locks before the
	// reservation statement takes its snapshot; both limits share one batch.
	const rows =
		coreStore(db) === "postgres"
			? (
					await db.batch([
						db
							.select({
								lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["share-email", code.shareLinkId, code.email])}, 0))`,
							})
							.from(sql`(select 1) as lock_scope`),
						db
							.select({
								lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["share-ip", code.ipHash])}, 0))`,
							})
							.from(sql`(select 1) as lock_scope`),
						reserve,
					])
				)[2]
			: await reserve;
	return rows.length === 1;
}

export async function consumeOsShareEmailCode(
	db: DbQueryClient,
	params: { linkId: string; email: string; codeHash: string; now: string },
): Promise<boolean> {
	const osShareEmailCodes = coreTable(db, d1OsShareEmailCodes);
	const latest = db
		.select({ id: osShareEmailCodes.id })
		.from(osShareEmailCodes)
		.where(
			and(
				eq(osShareEmailCodes.shareLinkId, params.linkId),
				eq(osShareEmailCodes.email, params.email),
			),
		)
		.orderBy(desc(osShareEmailCodes.createdAt), desc(osShareEmailCodes.id))
		.limit(1);
	const [row] = await db
		.update(osShareEmailCodes)
		.set({
			attempts: sql`${osShareEmailCodes.attempts} + 1`,
			consumedAt: sql`case when ${osShareEmailCodes.codeHash} = ${params.codeHash} then ${params.now} else null end`,
		})
		.where(
			and(
				eq(osShareEmailCodes.id, sql`(${latest})`),
				isNull(osShareEmailCodes.consumedAt),
				gt(osShareEmailCodes.expiresAt, params.now),
				sql`${osShareEmailCodes.attempts} < 5`,
			),
		)
		.returning({ consumedAt: osShareEmailCodes.consumedAt });
	return row?.consumedAt === params.now;
}
