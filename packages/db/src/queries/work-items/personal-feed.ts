import {
	and,
	eq,
	exists,
	isNull,
	ne,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { workInteractions } from "../../schema/work-interactions";
import { workItems } from "../../schema/work-items";

export function visibleWorkItemReference(
	db: DbQueryClient,
	reference: { orgId: SQLWrapper; workItemId: SQLWrapper },
	viewerUserId: string,
) {
	const items = coreTable(db, workItems);
	return exists(
		db
			.select({ one: sql`1` })
			.from(items)
			.where(
				and(
					eq(items.orgId, reference.orgId),
					eq(items.id, reference.workItemId),
					personalWorkFeedPredicate(db, viewerUserId),
				),
			),
	);
}

/** Person-owned work belongs to its owner or a requested recipient; team work is shared. */
export function personalWorkFeedPredicate(db: DbQueryClient, personId: string) {
	const items = coreTable(db, workItems);
	const needed = alias(coreTable(db, workInteractions), "needed");
	return or(
		isNull(items.accountableOwnerType),
		ne(items.accountableOwnerType, "user"),
		eq(items.accountableOwnerId, personId),
		exists(
			db
				.select({ one: sql`1` })
				.from(needed)
				.where(
					and(
						eq(needed.orgId, items.orgId),
						eq(needed.workItemId, items.id),
						eq(needed.targetType, "user").inlineParams(),
						eq(needed.targetId, personId),
					),
				),
		),
	);
}
