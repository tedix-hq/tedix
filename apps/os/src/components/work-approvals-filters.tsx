import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	type ApprovalFilter,
	describeApprovalFilter,
	filterApprovalItems,
	groupApprovalItems,
	isOpenDecision,
	partitionApprovalDigest,
} from "@/components/approval-inbox-filters";
import type { ApprovalListItem } from "@/components/approval-inbox-items";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { MCP_TOOL_CALL } from "@/lib/mcp-approval-context";

export function getApprovalRows(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
	now: number,
	focusApprovalId?: string,
) {
	const { urgent, routine } = partitionApprovalDigest(
		items,
		now,
		focusApprovalId,
	);
	const filteredRoutine = filterApprovalItems(routine, filter);
	return {
		filtered: filterApprovalItems(items, filter),
		filterLabel: describeApprovalFilter(items, filter),
		urgent,
		routineGroups: groupApprovalItems(filteredRoutine),
		recommended: filteredRoutine.filter(
			(item) =>
				item.actionType !== MCP_TOOL_CALL &&
				item.actionType !== HOME_MACHINE_WRITE_ACTION &&
				item.recommendation === "approved" &&
				isOpenDecision(item),
		),
	};
}

const ANY = "any";

function approvalFilterOptions(
	items: readonly ApprovalListItem[],
	filter: ApprovalFilter,
) {
	const tedis: Record<string, string> = { [ANY]: "Any tedi" };
	const tools: Record<string, string> = { [ANY]: "Any tool" };
	for (const item of items) {
		if (item.tedi) tedis[item.tedi.id] = item.tedi.name;
		if (item.actionType) tools[item.actionType] = item.actionType;
	}
	// A filter from the URL stays visible even when nothing matches it now.
	if (filter.tedi && !tedis[filter.tedi]) tedis[filter.tedi] = filter.tedi;
	if (filter.tool && !tools[filter.tool]) tools[filter.tool] = filter.tool;
	return [
		["tedi", "Tedi", tedis],
		["tool", "Tool", tools],
	] as const;
}

export function ApprovalFilters({
	items,
	filter,
	onChange,
}: {
	items: readonly ApprovalListItem[];
	filter: ApprovalFilter;
	onChange: (filter: ApprovalFilter) => void;
}) {
	const pick =
		(key: keyof ApprovalFilter) => (next: string | null | undefined) =>
			onChange({
				...filter,
				[key]: !next || next === ANY ? undefined : next,
			});
	return (
		<div className="grid gap-2 sm:grid-cols-2">
			{approvalFilterOptions(items, filter).map(([key, label, options]) => (
				<div className="grid min-w-0 gap-1" key={key}>
					<Text as="span" role="label" tone="secondary">
						{label}
					</Text>
					<Select
						value={filter[key] ?? ANY}
						items={options}
						onValueChange={pick(key)}
					>
						<SelectTrigger aria-label={label} className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Object.entries(options).map(([value, text]) => (
								<SelectItem key={value} value={value}>
									{text}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			))}
		</div>
	);
}
