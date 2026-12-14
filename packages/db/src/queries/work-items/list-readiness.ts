/**
 * Readiness for Work lists: the same read-only evaluation `work readiness`
 * and runner admission make, attached to list rows and counted over the
 * accepted Work a list filter selects. `dispatchState` alone is not readiness:
 * failure limits, approvals, open questions, dependencies and start dates
 * keep most dispatch-ready Work from starting.
 */
import type { DbQueryClient } from "../../query-client";
import type { WorkWaitKind } from "@tedix/api-contract/schemas/work-readiness";
import type { WorkItem, WorkItemReadiness } from "../../schema/work-items";
import {
	listWorkItemsPage,
	type ListWorkItemsPageOptions,
} from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemReadinessProjection } from "./readiness";

export interface WorkListReadiness {
	state: WorkItemReadiness;
	ready: boolean;
	waitingFor?: WorkWaitKind;
	/** The one-line reason it cannot start; null when it is ready. */
	reason: string | null;
}

export type WorkListReadinessFilter = "ready" | "not_ready";

/** Accepted Work a readiness count or filter evaluates before it says it is partial. */
const WORK_LIST_READINESS_LIMIT = 500;
const PROJECTION_PAGE = 50;
const LIST_PAGE = 100;

interface WorkListReadinessEntry {
	row: WorkListReadiness;
	summaryReason: string;
}

function waitKind(code: string, detail: string): WorkWaitKind {
	switch (code) {
		case "waiting_for_executor":
		case "capability_blocked":
			return "capability";
		case "waiting_for_person":
			return "person";
		case "waiting_for_check":
			return "check";
		case "waiting_for_review":
			return /(?:independent Check|independent executor|^Handed in\. Check )/.test(
				detail,
			)
				? "check"
				: "other";
		case "not_before":
			return "start_date";
		case "failure_limit":
			return "failure_limit";
		case "deferred":
			// Older deferrals stored just the runner's explanation.
			if (
				/^(?:Waiting for an executor with |Missing capability )/i.test(detail)
			)
				return "capability";
			if (detail.startsWith("Waiting until ")) return "start_date";
			return "other";
		default:
			return "other";
	}
}

/** Readiness of each accepted Work Item among `workItemIds`; others are absent. */
export async function readWorkListReadiness(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemIds: readonly string[];
		observedAt: string;
		includeWaitingFor?: boolean;
	},
) {
	const ids = [...new Set(params.workItemIds)];
	const result = new Map<string, WorkListReadinessEntry>();
	const starts = Array.from(
		{ length: Math.ceil(ids.length / PROJECTION_PAGE) },
		(_, i) => i * PROJECTION_PAGE,
	);
	// Pages are independent reads; run them together instead of one by one.
	const pages = await Promise.all(
		starts.map((start) =>
			listWorkItemReadinessProjection(db, {
				orgId: params.orgId,
				workItemIds: ids.slice(start, start + PROJECTION_PAGE),
				limit: PROJECTION_PAGE,
				observedAt: params.observedAt,
			}),
		),
	);
	for (const page of pages)
		for (const { workItem, readiness } of page.data) {
			const summaryReason = readiness.listReason ?? readiness.state;
			const reason = readiness.ready
				? null
				: (readiness.reasons[0]?.detail ?? "Readiness gave no reason");
			result.set(workItem.id, {
				row: {
					state: readiness.state,
					ready: readiness.ready,
					reason,
					...(params.includeWaitingFor && reason
						? { waitingFor: waitKind(summaryReason, reason) }
						: {}),
				},
				summaryReason,
			});
		}
	return result;
}

export interface WorkListReadinessScan {
	/** Unfiltered by readiness, including the exact accepted count beyond the scan cap. */
	firstPage?: { data: WorkItem[]; total: number };
	/** Accepted rows in list order with their readiness. */
	rows: { item: WorkItem; readiness: WorkListReadiness }[];
	counts: {
		ready: number;
		notReady: number;
		notReadyByReason: Record<string, number>;
		truncated: boolean;
	};
}

/**
 * Evaluate every accepted Work Item the list filters select, up to
 * {@link WORK_LIST_READINESS_LIMIT}, in the list's own order. A filter for
 * another disposition selects no accepted Work and evaluates nothing.
 */
export async function scanWorkListReadiness(
	db: DbQueryClient,
	options: Omit<ListWorkItemsPageOptions, "limit" | "offset">,
	observedAt: string,
	includeWaitingFor = false,
): Promise<WorkListReadinessScan> {
	const counts: WorkListReadinessScan["counts"] = {
		ready: 0,
		notReady: 0,
		notReadyByReason: {},
		truncated: false,
	};
	if (
		(options.disposition && options.disposition !== "accepted") ||
		options.excludeDisposition === "accepted"
	)
		return { rows: [], counts };
	const listPage = (offset: number) =>
		listWorkItemsPage(db, {
			...options,
			disposition: "accepted",
			excludeDisposition: undefined,
			limit: LIST_PAGE,
			offset,
		});
	const first = await listPage(0);
	const items: WorkItem[] = [...first.data];
	counts.truncated = first.total > WORK_LIST_READINESS_LIMIT;
	const wanted = Math.min(first.total, WORK_LIST_READINESS_LIMIT);
	if (first.data.length && wanted > first.data.length) {
		const offsets: number[] = [];
		for (let o = LIST_PAGE; o < wanted; o += LIST_PAGE) offsets.push(o);
		for (const page of await Promise.all(offsets.map(listPage)))
			items.push(...page.data);
	}
	const readiness = await readWorkListReadiness(db, {
		orgId: options.orgId,
		workItemIds: items.map((item) => item.id),
		observedAt,
		includeWaitingFor,
	});
	const rows = items.flatMap((item) => {
		const entry = readiness.get(item.id);
		if (!entry) return [];
		const { row, summaryReason } = entry;
		if (row.ready) counts.ready++;
		else {
			counts.notReady++;
			counts.notReadyByReason[summaryReason] =
				(counts.notReadyByReason[summaryReason] ?? 0) + 1;
		}
		return [{ item, readiness: row }];
	});
	return { rows, counts, firstPage: first };
}
