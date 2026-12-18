import { MCP_TOOL_CALL } from "@/lib/mcp-approval-context";
import type { ApprovalListItem } from "./approval-inbox-items";
import { machineApprovalData } from "./machine-approval-review";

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

/** Rows grouped by the tedi they act for, largest group first. */
export function groupApprovalItems(
	items: readonly ApprovalListItem[],
): { label: string; items: ApprovalListItem[] }[] {
	const groups = new Map<string, ApprovalListItem[]>();
	for (const item of items) {
		const label = item.tedi?.name ?? "Tedix";
		groups.set(label, [...(groups.get(label) ?? []), item]);
	}
	return [...groups.entries()]
		.map(([label, grouped]) => ({ label, items: grouped }))
		.sort(
			(a, b) =>
				b.items.length - a.items.length || a.label.localeCompare(b.label),
		);
}

/**
 * Collapse recurring display rows. An exact MCP call has its own approval
 * even if its displayed title and details match another call.
 */
export function collapseIdenticalItems(
	items: readonly ApprovalListItem[],
): ApprovalListItem[][] {
	const rows = new Map<string, ApprovalListItem[]>();
	for (const item of items) {
		const raw =
			item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
				? (item.raw as Record<string, unknown>)
				: null;
		if (
			item.actionType === MCP_TOOL_CALL ||
			machineApprovalData(raw?.payload) ||
			item.resolution
		) {
			rows.set(`single:${item.key}`, [item]);
			continue;
		}
		const key = [
			item.tedi?.id ?? "",
			item.kind,
			item.chip.label,
			item.where ?? "",
			item.title,
			item.details.join("\u0001"),
		].join("\u0000");
		rows.set(key, [...(rows.get(key) ?? []), item]);
	}
	return [...rows.values()];
}

/** Soonest expiry first; a request without a window goes last. */
export function bySoonestExpiry(
	a: { expiresAt: string | null },
	b: { expiresAt: string | null },
): number {
	const left = a.expiresAt ? Date.parse(a.expiresAt) : Number.POSITIVE_INFINITY;
	const right = b.expiresAt
		? Date.parse(b.expiresAt)
		: Number.POSITIVE_INFINITY;
	return left - right;
}
