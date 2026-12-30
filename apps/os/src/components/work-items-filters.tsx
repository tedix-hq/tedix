import { type WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { FunnelSimple } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { WORK_EXECUTOR_LABELS } from "@tedix/api-contract/utils/work-executor-label";
import {
	PRIORITY_LABELS,
	WAIT_LABELS,
	type WorkItemsFilters,
} from "@/components/work-items-columns";
import { FilterSelect, WorkProjectFilter } from "./work-item-filter-controls";
import { WorkGroupSelect } from "./work-group-select";
import { OS_COPY } from "@/shared/os-copy";

const READINESS_FILTER_LABELS = {
	ready: "Ready to start",
	not_ready: "Cannot start yet",
} as const;
/** "2 ready to start · 119 cannot start yet", from the check runners use. */
export function readinessSummary(counts: {
	ready: number;
	notReady: number;
	truncated: boolean;
}): string {
	return `${counts.ready} ready to start · ${counts.notReady} cannot start yet${counts.truncated ? " (first 500 checked)" : ""}`;
}

const KIND_LABELS = Object.fromEntries(
	WorkItemKindSchema.options.map((kind) => [kind, OS_COPY.work.kinds[kind]]),
) as Record<WorkItem["workKind"], string>;

/** Project and kind filters, shared by the Work page toolbar. */
export function WorkProjectKindFilters({
	project,
	kind,
	onChange,
}: {
	project: string | undefined;
	kind: WorkItem["workKind"] | undefined;
	onChange: (next: {
		project: string | undefined;
		kind: WorkItem["workKind"] | undefined;
	}) => void;
}) {
	return (
		<>
			<WorkProjectFilter
				project={project}
				className="w-full lg:w-40"
				onChange={(next) => onChange({ project: next, kind })}
			/>
			<FilterSelect
				label="Kind"
				value={kind}
				options={KIND_LABELS}
				className="w-full lg:w-40"
				onChange={(next) => onChange({ project, kind: next })}
			/>
		</>
	);
}

/** The less common filters, behind one button that counts the active ones. */
export function MoreFilters({
	filters,
	done,
	statuses,
	owners,
	sharedFilters,
	compact,
	onClear,
	change,
}: {
	filters: WorkItemsFilters;
	done: boolean;
	statuses: readonly WorkItem["disposition"][];
	owners: Record<string, string>;
	sharedFilters: boolean;
	compact: boolean;
	onClear?: () => void;
	change: (next: Partial<WorkItemsFilters>) => void;
}) {
	const [open, setOpen] = useState(false);
	const active = [
		done ? filters.status === "cancelled" : filters.status,
		filters.priority,
		filters.owner,
		filters.executor,
		!sharedFilters || compact ? filters.group : undefined,
		compact ? filters.project : undefined,
		compact ? filters.kind : undefined,
		compact ? filters.goal : undefined,
		done ? undefined : filters.readiness,
		done ? undefined : filters.waitingFor,
		done ? undefined : filters.due,
	].filter(Boolean).length;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<Button
						variant={active ? "secondary" : "outline"}
						className={compact ? "w-full" : "max-lg:col-span-2 max-lg:w-full"}
					/>
				}
			>
				<FunnelSimple aria-hidden size={14} />
				{active ? `Filters (${active})` : "Filters"}
			</PopoverTrigger>
			<PopoverContent
				align={compact ? "start" : "end"}
				className="grid w-72 gap-3 p-3"
			>
				{compact && (
					<>
						<WorkProjectKindFilters
							project={filters.project}
							kind={filters.kind}
							onChange={change}
						/>
						{onClear && (
							<Button
								variant="outline"
								onClick={() => {
									onClear();
									setOpen(false);
								}}
							>
								Clear filters
							</Button>
						)}
					</>
				)}
				<FilterSelect
					showLabel
					label={OS_COPY.work.status}
					anyLabel={
						done
							? undefined
							: filters.due
								? "Any open status"
								: OS_COPY.work.dispositions.accepted
					}
					value={filters.status}
					options={
						{
							...(done ? {} : { open: "Open (includes proposed)" }),
							...Object.fromEntries(
								statuses.map((status) => [
									status,
									OS_COPY.work.dispositions[status],
								]),
							),
						} as Record<NonNullable<WorkItemsFilters["status"]>, string>
					}
					onChange={(status) => change({ status })}
				/>
				{!done && (
					<FilterSelect
						showLabel
						label="Due date"
						value={filters.due}
						options={{
							overdue: "Overdue",
							week: "Overdue or due in 7 days",
						}}
						onChange={(due) =>
							change({
								due,
								...(due &&
								(filters.status === "completed" ||
									filters.status === "cancelled")
									? { status: undefined }
									: {}),
							})
						}
					/>
				)}
				{!sharedFilters || compact ? (
					<WorkGroupSelect
						value={filters.group}
						onChange={(group) => change({ group })}
					/>
				) : null}
				<FilterSelect
					showLabel
					label="Priority"
					value={filters.priority}
					options={PRIORITY_LABELS}
					onChange={(priority) => change({ priority })}
				/>
				<FilterSelect
					showLabel
					label={OS_COPY.work.owner}
					value={filters.owner}
					options={owners}
					onChange={(owner) => change({ owner })}
				/>
				<FilterSelect<WorkExecutor>
					showLabel
					label="Done by"
					value={filters.executor}
					options={WORK_EXECUTOR_LABELS}
					onChange={(executor) => change({ executor })}
				/>
				{done ? null : (
					<FilterSelect
						showLabel
						label="Can start"
						value={filters.readiness}
						options={READINESS_FILTER_LABELS}
						onChange={(readiness) =>
							change({
								readiness,
								...(readiness === "ready" ? { waitingFor: undefined } : {}),
							})
						}
					/>
				)}
				{!done && (
					<FilterSelect
						showLabel
						label="Waiting for"
						anyLabel="Any reason"
						value={filters.waitingFor}
						options={WAIT_LABELS}
						onChange={(waitingFor) =>
							change({
								waitingFor,
								...(waitingFor && filters.readiness === "ready"
									? { readiness: undefined }
									: {}),
							})
						}
					/>
				)}
			</PopoverContent>
		</Popover>
	);
}
