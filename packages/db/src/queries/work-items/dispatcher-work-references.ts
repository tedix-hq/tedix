import { and, eq, inArray } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema/work-items";

/** Resolve active and completed references without exposing another organization's Work. */
export async function listDispatcherWorkReferences(
	db: DbQueryClient,
	orgId: string,
	ids: ReadonlySet<string>,
) {
	if (!ids.size) return [];
	const w = coreTable(db, workItems);
	return db
		.select({
			id: w.id,
			title: w.title,
			priority: w.priority,
			disposition: w.disposition,
			completedAt: w.completedAt,
		})
		.from(w)
		.where(
			and(
				eq(w.orgId, orgId),
				anyIds(db, w.id, [...ids]),
				inArray(w.disposition, ["accepted", "completed"]),
			),
		);
}
