import {
	listWorkItemsPage,
	type ListWorkItemsPageOptions,
} from "@tedix/db/queries/work-items/work-item-reads";
import {
	readWorkListReadiness,
	scanWorkListReadiness,
	type WorkListReadinessFilter,
} from "@tedix/db/queries/work-items/list-readiness";
import type { DbQueryClient } from "@tedix/db/query-client";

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
		reasonCounts?: boolean;
		groupReadyByProject?: boolean;
	},
) {
	const observedAt = new Date().toISOString();
	const { limit, offset, ...filters } = options;
	const scan =
		request.filter ||
		((request.counts || request.groupReadyByProject) && offset === 0)
			? await scanWorkListReadiness(db, filters, observedAt)
			: undefined;
	let readinessCounts;
	if (scan && offset === 0) {
		const { notReadyByReason, ...totals } = scan.counts;
		readinessCounts = request.reasonCounts
			? { ...totals, notReadyByReason }
			: totals;
	}
	const projectCounts = new Map<string | null, number>();
	if (request.groupReadyByProject && scan && offset === 0) {
		for (const { item, readiness } of scan.rows) {
			if (readiness.ready)
				projectCounts.set(
					item.projectId,
					(projectCounts.get(item.projectId) ?? 0) + 1,
				);
		}
	}
	const readyByProject =
		request.groupReadyByProject && readinessCounts
			? Array.from(projectCounts, ([projectId, ready]) => ({
					projectId,
					ready,
				}))
			: undefined;
	if (request.filter && scan) {
		const ready = request.filter === "ready";
		const matching = scan.rows.filter((row) => row.readiness.ready === ready);
		return {
			data: matching.slice(offset, offset + limit).map((row) => row.item),
			total: matching.length,
			readiness: new Map(scan.rows.map((row) => [row.item.id, row.readiness])),
			readinessCounts,
			readyByProject,
		};
	}
	// Counting readiness already fetched the first accepted page in list order.
	// Mixed-disposition lists still need their own page.
	const page =
		scan?.firstPage && options.disposition === "accepted" && offset === 0
			? {
					data: scan.firstPage.data.slice(0, limit),
					total: scan.firstPage.total,
				}
			: await listWorkItemsPage(db, options);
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
		for (const [id, { row }] of await readWorkListReadiness(db, {
			orgId: options.orgId,
			workItemIds: missing,
			observedAt,
		}))
			readiness.set(id, row);
	return { ...page, readiness, readinessCounts, readyByProject };
}
