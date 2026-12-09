import {
	listWorkItemsPage,
	type ListWorkItemsPageOptions,
} from "@tedix/db/queries/work-items/crud";
import {
	readWorkListReadiness,
	scanWorkListReadiness,
	type WorkListReadiness,
	type WorkListReadinessFilter,
	type WorkListReadinessScan,
} from "@tedix/db/queries/work-items/list-readiness";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkItem } from "@tedix/db/schema/work-items";

/**
 * One Work list page with readiness from the check `work readiness` and
 * runners use. A readiness filter evaluates the accepted Work the filters
 * select and pages the matches; counts come with the first page.
 */
export async function readWorkListPage(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions & { limit: number; offset: number },
	request: {
		filter?: WorkListReadinessFilter;
		rows: boolean;
		counts: boolean;
	},
): Promise<{
	data: WorkItem[];
	total: number;
	readiness: Map<string, WorkListReadiness>;
	readinessCounts?: WorkListReadinessScan["counts"];
}> {
	const observedAt = new Date().toISOString();
	const { limit, offset, ...filters } = options;
	const scan =
		request.filter || (request.counts && offset === 0)
			? await scanWorkListReadiness(db, filters, observedAt)
			: undefined;
	const readinessCounts = scan && offset === 0 ? scan.counts : undefined;
	if (request.filter && scan) {
		const ready = request.filter === "ready";
		const matching = scan.rows.filter((row) => row.readiness.ready === ready);
		return {
			data: matching.slice(offset, offset + limit).map((row) => row.item),
			total: matching.length,
			readiness: new Map(scan.rows.map((row) => [row.item.id, row.readiness])),
			readinessCounts,
		};
	}
	const page = await listWorkItemsPage(db, options);
	const readiness = new Map(
		scan?.rows.map((row) => [row.item.id, row.readiness]) ?? [],
	);
	const missing = request.rows
		? page.data
				.filter(
					(item) => item.disposition === "accepted" && !readiness.has(item.id),
				)
				.map((item) => item.id)
		: [];
	if (missing.length)
		for (const [id, value] of await readWorkListReadiness(db, {
			orgId: options.orgId,
			workItemIds: missing,
			observedAt,
		}))
			readiness.set(id, value);
	return { ...page, readiness, readinessCounts };
}
