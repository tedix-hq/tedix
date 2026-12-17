import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { workCaseItems } from "../../schema/work-factory";
import { workItems } from "../../schema/work-items";

/** Scope by explicit Work group membership, independent of the item's project. */
export function workGroupFilter(
	db: DbQueryClient,
	scope: { orgId: string; epicId?: string; withoutWorkGroup?: boolean },
) {
	if (!scope.epicId && !scope.withoutWorkGroup) return undefined;
	const memberships = coreTable(db, workCaseItems);
	const items = coreTable(db, workItems);
	return and(
		// bound-params: The membership subquery binds only the organization ID and group ID.
		scope.epicId
			? inArray(
					items.id,
					db
						.select({ id: memberships.workItemId })
						.from(memberships)
						.where(
							and(
								eq(memberships.orgId, scope.orgId),
								eq(memberships.caseId, scope.epicId),
							),
						),
				)
			: undefined,
		scope.withoutWorkGroup
			? notExists(
					db
						.select({ one: sql`1` })
						.from(memberships)
						.where(
							and(
								eq(memberships.orgId, items.orgId),
								eq(memberships.workItemId, items.id),
							),
						),
				)
			: undefined,
	);
}
