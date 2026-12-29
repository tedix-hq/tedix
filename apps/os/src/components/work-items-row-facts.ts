import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { z } from "zod";
import { plainWorkText, workDate, workStartDay } from "@/lib/work-detail";
import { workOwnerName } from "@/lib/work-display";
import { type WorkHomeSearch } from "@/lib/work-home-search";
import {
	executorLabel,
	nextWorkAction,
	runCostLabel,
	WAIT_LABELS,
} from "./work-items-row-labels";

export {
	PRIORITY_LABELS,
	PRIORITY_ORDER,
	WAIT_LABELS,
} from "./work-items-row-labels";

export type WorkItemsFilters = Pick<
	WorkHomeSearch,
	| "status"
	| "project"
	| "kind"
	| "executor"
	| "readiness"
	| "waitingFor"
	| "due"
	| "q"
	| "priority"
	| "owner"
	| "goal"
	| "group"
>;
export type WorkItemRow = Pick<
	WorkItem,
	| "id"
	| "title"
	| "disposition"
	| "priority"
	| "projectId"
	| "parentWorkItemId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "dueDate"
	| "deadline"
	| "executorType"
	| "executorId"
	| "createdAt"
	| "updatedAt"
	| "workKind"
	| "version"
> &
	Partial<
		Pick<
			z.infer<typeof WorkItemListRowSchema>,
			| "acceptedAt"
			| "completedAt"
			| "startAt"
			| "dispatchState"
			| "metadata"
			| "reviewPolicy"
			| "handedInAt"
			| "reviewDueAt"
			| "reviewWorkItemId"
			| "reviewExecutorId"
			| "projectName"
			| "reviewRound"
			| "reviewerId"
			| "reviewerType"
			| "stewardId"
			| "stewardType"
			| "latestAttempt"
			| "activeAttempt"
			| "readiness"
			| "runCost"
		>
	>;

/** The epic is the parent Work Item; its title comes from the loaded rows. */
function parentOf(item: WorkItemRow, items: readonly WorkItemRow[]) {
	if (!item.parentWorkItemId) return null;
	const parent = items.find((row) => row.id === item.parentWorkItemId);
	return { id: item.parentWorkItemId, title: parent?.title };
}

export const updatedAt = (item: WorkItemRow) =>
	item.updatedAt ?? item.createdAt;
export const workItemHref = (id: string) => `/work/items/${id}`;
export const isOpen = (item: WorkItemRow) =>
	item.disposition === "proposed" || item.disposition === "accepted";

export type RowContext = {
	items: readonly WorkItemRow[];
	factsByItem: WeakMap<WorkItemRow, ReturnType<typeof computeRowFacts>>;
	principalNames?: Map<string, string>;
	now: number;
	planned: boolean;
	requests: Map<string, string>;
	capabilityLinks?: Record<string, string>;
};

/** The date a readiness reason says the Work waits for. */
export function waitDate(detail: string): string | undefined {
	return /^(?:Waits for its start date, |Waiting until )(\S+?)\.(?:\s|$)/.exec(
		detail,
	)?.[1];
}

export function waitingForDetails(item: WorkItemRow, context: RowContext) {
	const wait = item.readiness;
	if (!wait || wait.ready) return null;
	const detail = wait.reason ?? "Reason unavailable";
	let label = plainWorkText(detail);
	let href: string | undefined;
	switch (wait.waitingFor) {
		case "capability": {
			const block = item.metadata?.runBlock;
			label =
				isRecord(block) &&
				block.version === item.version &&
				block.detail === detail &&
				typeof block.capability === "string"
					? block.capability
					: detail
							.replace(
								/^(?:Waiting for an executor with |Missing capability )/i,
								"",
							)
							.replace(/ \(runner wrote:.*$/s, "")
							.replace(/\. Update the Work when the blocker clears\.$/, "");
			if (
				context.capabilityLinks &&
				Object.hasOwn(context.capabilityLinks, label)
			)
				href = context.capabilityLinks[label];
			break;
		}
		case "person":
		case "agent": {
			label = WAIT_LABELS[wait.waitingFor];
			break;
		}
		case "start_date": {
			const date = waitDate(detail) ?? item.startAt;
			if (date)
				label = date.endsWith("T00:00:00.000Z")
					? workDate(workStartDay(date))
					: workDate(date, true);
			break;
		}
		case "check":
			label = WAIT_LABELS.check;
			if (item.reviewWorkItemId) href = workItemHref(item.reviewWorkItemId);
			break;
		case "failure_limit":
			label = "Failure limit reached";
			break;
	}
	const blocker = /^Blocked by ([0-9a-f-]{36})$/.exec(detail)?.[1];
	if (blocker) {
		const title = context.items.find((row) => row.id === blocker)?.title;
		label = title ? plainWorkText(title) : "Another task";
		href = workItemHref(blocker);
	}
	const request = context.requests.get(item.id);
	if (!href && request) href = `/work/interactions/${request}`;
	return { detail, href, label };
}

function computeRowFacts(item: WorkItemRow, context: RowContext) {
	const owner = workOwnerName(
		item.accountableOwnerType,
		item.accountableOwnerId,
		context.principalNames,
	);
	const executor = executorLabel(item);
	return {
		owner,
		executor,
		next: nextWorkAction(
			item,
			owner,
			executor,
			context.now,
			context.principalNames,
		),
		project: item.projectId ? (item.projectName ?? "Open project") : null,
		parent: parentOf(item, context.items),
		cost: runCostLabel(item.runCost),
	};
}

export function rowFacts(item: WorkItemRow, context: RowContext) {
	const cached = context.factsByItem.get(item);
	if (cached) return cached;
	const facts = computeRowFacts(item, context);
	context.factsByItem.set(item, facts);
	return facts;
}
