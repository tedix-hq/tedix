import { and, eq, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	osShareLinks,
	osSharePasswordAttempts,
} from "../schema-pg/tables/workspaces";

/**
 * Take one password try before the password is checked, so parallel guesses
 * cannot slip past the limit. Returns false when the link or this visitor has
 * used up the window. A correct password gives its try back.
 */
export async function reserveOsSharePasswordAttempt(
	db: DbQueryClient,
	params: {
		id: string;
		shareLinkId: string;
		ipHash: string;
		createdAt: string;
		windowStart: string;
		perVisitor: number;
		perLink: number;
	},
): Promise<boolean> {
	const inWindow = sql`share_link_id = ${params.shareLinkId} and created_at > ${params.windowStart}`;
	const rows = (
		await db.batch([
			db
				.select({
					lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["share-password", params.shareLinkId])}, 0))`,
				})
				.from(sql`(select 1) as lock_scope`),
			db
				.delete(osSharePasswordAttempts)
				.where(
					and(
						eq(osSharePasswordAttempts.shareLinkId, params.shareLinkId),
						lt(osSharePasswordAttempts.createdAt, params.windowStart),
					),
				),
			db
				.insert(osSharePasswordAttempts)
				.select(
					db
						.select({
							id: sql<string>`${params.id}`.as("id"),
							shareLinkId: sql<string>`${params.shareLinkId}`.as(
								"share_link_id",
							),
							ipHash: sql<string>`${params.ipHash}`.as("ip_hash"),
							createdAt: sql<string>`${params.createdAt}`.as("created_at"),
						})
						.from(osShareLinks)
						.where(
							and(
								eq(osShareLinks.id, params.shareLinkId),
								sql`(select count(*) from ${osSharePasswordAttempts} where ${inWindow} and ip_hash = ${params.ipHash}) < ${params.perVisitor}`,
								sql`(select count(*) from ${osSharePasswordAttempts} where ${inWindow}) < ${params.perLink}`,
							),
						),
				)
				.returning({ id: osSharePasswordAttempts.id }),
		])
	)[2];
	return rows.length === 1;
}

export async function releaseOsSharePasswordAttempt(
	db: DbQueryClient,
	id: string,
): Promise<void> {
	await db
		.delete(osSharePasswordAttempts)
		.where(eq(osSharePasswordAttempts.id, id));
}
