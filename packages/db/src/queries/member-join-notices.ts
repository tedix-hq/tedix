import { and, desc, eq } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { memberJoinNotices } from "../schema-pg/tables/organizations";

type Reader = { organizationId: string; userId: string; readerIds: string[] };

function forInviter(reader: Reader) {
	return and(
		eq(memberJoinNotices.organizationId, reader.organizationId),
		anyIds(memberJoinNotices.inviterId, reader.readerIds),
	);
}

export function listMemberJoinNotices(
	db: DbQueryClient,
	reader: Reader,
	limit: number,
) {
	return db
		.select()
		.from(memberJoinNotices)
		.where(forInviter(reader))
		.orderBy(desc(memberJoinNotices.joinedAt), desc(memberJoinNotices.id))
		.limit(limit);
}

export async function markMemberJoinsRead(
	db: DbQueryClient,
	reader: Reader,
	ids?: readonly string[],
) {
	if (ids?.length === 0) return;
	await db
		.delete(memberJoinNotices)
		.where(and(forInviter(reader), ids && anyIds(memberJoinNotices.id, ids)));
	announceUnreadChange(reader.organizationId, { userId: reader.userId });
}
