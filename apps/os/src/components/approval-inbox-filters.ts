import type { ApprovalListItem } from "./approval-inbox-items";

/** Requests a person can approve or reject outright (no pending decision). */
export function isOpenDecision(item: ApprovalListItem): boolean {
	return item.resolution === null;
}

/** Narrow the Needs you list to one tedi and/or one tool or action. */
export type ApprovalFilter = { tedi?: string; tool?: string };

export function filterApprovalItems(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
): ApprovalListItem[] {
	return items.filter(
		(item) =>
			(!filter.tedi || item.tedi?.id === filter.tedi) &&
			(!filter.tool || item.actionType === filter.tool),
	);
}

/** Words for the confirm text, e.g. "for Scout · mcp.tool_call". */
export function describeApprovalFilter(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
): string | null {
	const parts: string[] = [];
	if (filter.tedi)
		parts.push(
			items.find((item) => item.tedi?.id === filter.tedi)?.tedi?.name ??
				filter.tedi,
		);
	if (filter.tool) parts.push(filter.tool);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/** Digest membership follows the existing inbox scope and decision authority. */
export function partitionApprovalDigest(
	items: readonly ApprovalListItem[],
	now: number,
	focusApprovalId?: string,
) {
	const urgent: ApprovalListItem[] = [];
	const routine: ApprovalListItem[] = [];
	for (const item of items) {
		if (item.expiresAt && Date.parse(item.expiresAt) <= now) continue;
		const immediate =
			item.urgent ||
			item.resolution ||
			(item.target.plane === "runtime" &&
				item.target.approvalId === focusApprovalId);
		(immediate ? urgent : routine).push(item);
	}
	return { urgent, routine };
}

/** Rows grouped by tedi identity, largest group first. */
export function groupApprovalItems(
	items: readonly ApprovalListItem[],
): { key: string; label: string; items: ApprovalListItem[] }[] {
	const groups = new Map<string, ApprovalListItem[]>();
	for (const item of items) {
		const key = item.tedi ? `tedi:${item.tedi.id}` : "tedix";
		groups.set(key, [...(groups.get(key) ?? []), item]);
	}
	return [...groups.entries()]
		.map(([key, grouped]) => ({
			key,
			label: grouped[0]?.tedi?.name ?? "Tedix",
			items: grouped,
		}))
		.sort(
			(a, b) =>
				b.items.length - a.items.length || a.label.localeCompare(b.label),
		);
}
