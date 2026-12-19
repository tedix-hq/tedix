import { and, eq, inArray } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema/work-items";

/** Resolve reported references without exposing another organization's Work. */
export async function listDispatcherWorkReferences(
	db: DbQueryClient,
	orgId: string,
	ids: string[],
) {
	const w = coreTable(db, workItems);
	const unique = [...new Set(ids)];
	const rows: Pick<
		typeof workItems.$inferSelect,
		"id" | "title" | "priority" | "disposition" | "completedAt"
	>[] = [];
	for (let offset = 0; offset < unique.length; offset += 50) {
		rows.push(
			...(await db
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
						inArray(w.id, unique.slice(offset, offset + 50)),
					),
				)),
		);
	}
	return rows;
}
