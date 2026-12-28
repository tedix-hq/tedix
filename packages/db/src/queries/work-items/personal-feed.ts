import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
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
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";

export function visibleWorkItemReference(
	db: DbQueryClient,
	reference: { orgId: SQLWrapper; workItemId: SQLWrapper },
	viewerUserId: string,
) {
	const items = workItems;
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
	const items = workItems;
	const needed = alias(workInteractions, "needed");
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
