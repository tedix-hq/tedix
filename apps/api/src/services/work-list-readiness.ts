import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { type ListWorkItemsPageOptions } from "@tedix/db/queries/work-items/work-item-list-filters";
import {
	groupWorkCapabilityBlockers,
	readWorkListReadiness,
	scanWorkListReadiness,
	type WorkListReadinessFilter,
} from "@tedix/db/queries/work-items/list-readiness";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkWaitKind } from "@tedix/api-contract/schemas/work-readiness";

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
		waitingFor?: WorkWaitKind;
		includeWaitingFor?: boolean;
		rows: boolean;
		counts: boolean;
		reasonCounts?: boolean;
		includeCapabilityBlockers?: boolean;
		groupReadyByProject?: boolean;
	},
) {
	const observedAt = new Date().toISOString();
	const { limit, offset, ...filters } = options;
	const includeWaitingFor = Boolean(
		request.includeWaitingFor || request.waitingFor,
	);
	const scan =
		request.filter ||
		request.waitingFor ||
		((request.counts ||
			request.groupReadyByProject ||
			request.includeCapabilityBlockers) &&
			offset === 0)
			? await scanWorkListReadiness(db, filters, observedAt, includeWaitingFor)
			: undefined;
	let readinessCounts;
	if (scan && offset === 0) {
		const { notReadyByReason, ...totals } = scan.counts;
		readinessCounts = {
			...totals,
			...(request.reasonCounts ? { notReadyByReason } : {}),
			...(request.includeCapabilityBlockers
				? { capabilityBlockers: groupWorkCapabilityBlockers(scan.rows) }
				: {}),
		};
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
	if ((request.filter || request.waitingFor) && scan) {
		const matching = scan.rows.filter(
			({ readiness }) =>
				(!request.filter || readiness.ready === (request.filter === "ready")) &&
				(!request.waitingFor || readiness.waitingFor === request.waitingFor),
		);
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
			includeWaitingFor,
		}))
			readiness.set(id, row);
	return { ...page, readiness, readinessCounts, readyByProject };
}
