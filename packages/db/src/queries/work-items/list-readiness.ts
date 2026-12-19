/**
 * Readiness for Work lists: the same read-only evaluation `work readiness`
 * and runner admission make, attached to list rows and counted over the
 * accepted Work a list filter selects. `dispatchState` alone is not readiness:
 * failure limits, approvals, open questions, dependencies and start dates
 * keep most dispatch-ready Work from starting.
 */
import type { DbQueryClient } from "../../query-client";
import type { WorkWaitKind } from "@tedix/api-contract/schemas/work-readiness";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreStore } from "../../core-store/dialect";
import type { WorkItemReadiness } from "../../schema/work-item-enums";
import type { WorkItem } from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { type ListWorkItemsPageOptions } from "@tedix/db/queries/work-items/work-item-list-filters";
import { listWorkItemReadinessProjection } from "./readiness-projection";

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

const CAPABILITY_WAIT_PREFIX =
	/^(?:Waiting for an executor with |Missing capability )/i;

function capabilityGrantPath(capability: string): string {
	if (capability.startsWith("cloudflare:"))
		return "Cloudflare account admin: grant scoped access to the required resource.";
	if (capability === "platform:admin")
		return "Tedix platform admin: handle the platform-only operation or arrange approved scoped access.";
	if (/^dispatcher(?: |:|$)/.test(capability))
		return "Runner operator: route the Work to an authorized runner.";
	if (/^work\.scope(?: |$)/.test(capability))
		return "Work owner: revise and accept the Work scope.";
	if (/^(?:connections\.|mcp:)/.test(capability))
		return "Tedix organization owner or admin: review connection or agent access.";
	return "Provider or connection owner: grant scoped access. The Work owner can reroute or revise the Work.";
}

function recordedCapabilityBlocker(
	item: WorkItem,
	summaryReason: string,
	detail: string | null,
) {
	if (item.workKind !== "coding" || !detail) return;
	if (waitKind(summaryReason, detail) !== "capability") return;
	const block = item.metadata?.runBlock;
	const currentBlock =
		summaryReason === "waiting_for_executor" &&
		isRecord(block) &&
		block.kind === "capability" &&
		block.version === item.version
			? block
			: undefined;
	const capability =
		typeof currentBlock?.capability === "string"
			? currentBlock.capability.trim()
			: (CAPABILITY_WAIT_PREFIX.test(detail)
					? detail
							.replace(CAPABILITY_WAIT_PREFIX, "")
							.split(/ \(runner wrote:|\. No verification delegate/, 1)[0]
					: undefined
				)?.trim();
	if (!capability) return;
	const waitSince = currentBlock?.firstBlockedAt ?? currentBlock?.settledAt;
	const waitTime = typeof waitSince === "string" ? Date.parse(waitSince) : NaN;
	return {
		capability,
		oldestWaitSince: Number.isFinite(waitTime)
			? new Date(waitTime).toISOString()
			: null,
	};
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
			if (CAPABILITY_WAIT_PREFIX.test(detail)) return "capability";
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
	const readPage = (workItemIds: string[]) =>
		listWorkItemReadinessProjection(db, {
			orgId: params.orgId,
			workItemIds,
			limit: PROJECTION_PAGE,
			observedAt: params.observedAt,
		});
	const collect = (page: Awaited<ReturnType<typeof readPage>>) => {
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
	};
	const pages = chunkForBoundParams(ids, PROJECTION_PAGE);
	// Each projection already overlaps reads within the request's small Pg pool.
	if (coreStore(db) === "postgres") {
		for (const page of pages) collect(await readPage(page));
	} else {
		for (const page of await Promise.all(pages.map(readPage))) collect(page);
	}
	return result;
}

export interface WorkListReadinessScan {
	/** Unfiltered by readiness, including the exact accepted count beyond the scan cap. */
	firstPage?: { data: WorkItem[]; total: number };
	/** Accepted rows in list order with their readiness. */
	rows: {
		item: WorkItem;
		readiness: WorkListReadiness;
		summaryReason: string;
	}[];
	counts: {
		ready: number;
		notReady: number;
		notReadyByReason: Record<string, number>;
		truncated: boolean;
	};
}

export function groupWorkCapabilityBlockers(
	rows: WorkListReadinessScan["rows"],
) {
	const groups = new Map<
		string,
		{
			capability: string;
			count: number;
			oldestWaitSince: string | null;
			workItemId: string;
			grantPath: string;
		}
	>();
	for (const { item, readiness, summaryReason } of rows) {
		const blocker = recordedCapabilityBlocker(
			item,
			summaryReason,
			readiness.reason,
		);
		if (!blocker) continue;
		const { capability, oldestWaitSince } = blocker;
		const group = groups.get(capability);
		if (!group) {
			groups.set(capability, {
				...blocker,
				count: 1,
				workItemId: item.id,
				grantPath: capabilityGrantPath(capability),
			});
			continue;
		}
		group.count++;
		if (
			oldestWaitSince &&
			(!group.oldestWaitSince || oldestWaitSince < group.oldestWaitSince)
		) {
			group.oldestWaitSince = oldestWaitSince;
			group.workItemId = item.id;
		}
	}
	return [...groups.values()].sort(
		(a, b) => b.count - a.count || a.capability.localeCompare(b.capability),
	);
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
		if (coreStore(db) === "postgres") {
			for (const offset of offsets)
				items.push(...(await listPage(offset)).data);
		} else {
			for (const page of await Promise.all(offsets.map(listPage)))
				items.push(...page.data);
		}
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
			counts.notReadyByReason[row.state] =
				(counts.notReadyByReason[row.state] ?? 0) + 1;
		}
		return [{ item, readiness: row, summaryReason }];
	});
	return { rows, counts, firstPage: first };
}
