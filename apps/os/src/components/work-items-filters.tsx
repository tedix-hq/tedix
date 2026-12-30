import { type WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { FunnelSimple, X } from "@phosphor-icons/react";
import { useState } from "react";
import type { WorkListReadinessCountsSchema } from "@tedix/api-contract/schemas/work-readiness";
import type { z } from "zod";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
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
import { formatCount } from "@/lib/format";
import { OS_COPY } from "@/shared/os-copy";

const READINESS_FILTER_LABELS = {
	ready: "Ready to start",
	not_ready: "Cannot start yet",
} as const;
const DUE_LABELS = { overdue: "Overdue", week: "Overdue or due in 7 days" };

const KIND_LABELS = Object.fromEntries(
	WorkItemKindSchema.options.map((kind) => [kind, OS_COPY.work.kinds[kind]]),
) as Record<WorkItem["workKind"], string>;

const READINESS_OPTIONS = ["ready", "not_ready"] as const;

export function ReadinessFilters({
	filters,
	counts,
	mixedStatus,
	change,
}: {
	filters: WorkItemsFilters;
	counts?: z.infer<typeof WorkListReadinessCountsSchema>;
	mixedStatus: boolean;
	change: (next: Partial<WorkItemsFilters>) => void;
}) {
	// The scan counts both readiness states before the waiting reason is applied.
	const scopedCounts = filters.waitingFor ? undefined : counts;
	const checked = scopedCounts ? scopedCounts.ready + scopedCounts.notReady : 0;
	return (
		<div
			role="group"
			aria-label="Task readiness"
			className="grid w-fit max-w-full gap-1"
		>
			<div className="flex flex-wrap gap-1.5">
				{READINESS_OPTIONS.map((readiness) => {
					const active = filters.readiness === readiness;
					const value =
						readiness === "ready"
							? scopedCounts?.ready
							: scopedCounts?.notReady;
					return (
						<Button
							key={readiness}
							size="sm"
							variant={active ? "secondary" : "outline"}
							aria-pressed={active}
							onClick={() =>
								change(
									active
										? { readiness: undefined }
										: {
												readiness,
												...(readiness === "ready"
													? { waitingFor: undefined }
													: {}),
											},
								)
							}
						>
							{READINESS_FILTER_LABELS[readiness]}
							{value !== undefined && (
								<span className="tabular-nums">{formatCount(value)}</span>
							)}
							{active && <X aria-hidden size={12} />}
						</Button>
					);
				})}
			</div>
			{scopedCounts && !scopedCounts.truncated && checked > 0 && (
				<div
					aria-hidden="true"
					data-slot="readiness-bar"
					className="h-1 overflow-hidden rounded-full bg-kumo-line"
				>
					<div
						className="h-full bg-kumo-success"
						style={{ width: `${(scopedCounts.ready / checked) * 100}%` }}
					/>
				</div>
			)}
			{(counts?.truncated || (scopedCounts && mixedStatus)) && (
				<Text role="caption" tone="secondary">
					{counts?.truncated
						? "First 500 accepted tasks checked"
						: "Accepted tasks only"}
				</Text>
			)}
		</div>
	);
}

export function ActiveWorkFilters({
	filters,
	done,
	owners,
	change,
}: {
	filters: WorkItemsFilters;
	done: boolean;
	owners: Record<string, string>;
	change: (next: Partial<WorkItemsFilters>) => void;
}) {
	const {
		status,
		priority,
		owner,
		project,
		kind,
		goal,
		group,
		executor,
		waitingFor,
		due,
	} = filters;
	const labels: Partial<Record<keyof WorkItemsFilters, string>> = {
		status:
			status && (!done || status === "cancelled")
				? status === "open"
					? "Open tasks"
					: OS_COPY.work.dispositions[status]
				: undefined,
		priority: priority ? `Priority: ${PRIORITY_LABELS[priority]}` : undefined,
		owner: owner ? `Owner: ${owners[owner]}` : undefined,
		project: project ? "Selected project" : undefined,
		kind: kind ? KIND_LABELS[kind] : undefined,
		goal: goal ? "Selected goal" : undefined,
		group:
			group === "none"
				? "No work group"
				: group
					? "Selected work group"
					: undefined,
		executor: executor
			? `Done by: ${WORK_EXECUTOR_LABELS[executor]}`
			: undefined,
		waitingFor: waitingFor
			? `Waiting for: ${WAIT_LABELS[waitingFor]}`
			: undefined,
		due: due ? DUE_LABELS[due] : undefined,
		q:
			filters.q && filters.q.trim().length >= 2
				? `Title: ${filters.q.trim()}`
				: undefined,
	};
	const active = Object.entries(labels).filter(
		([, label]) => label !== undefined,
	);
	if (!active.length) return null;
	return (
		<div
			className="flex min-w-0 flex-wrap gap-1.5"
			role="group"
			aria-label="Active filters"
		>
			{active.map(([key, label]) => (
				<Button
					key={key}
					size="sm"
					variant="secondary"
					className="max-w-full"
					aria-label={`Remove filter: ${label}`}
					onClick={() => change({ [key]: undefined })}
				>
					<span className="truncate">{label}</span>
					<X aria-hidden size={12} className="shrink-0" />
				</Button>
			))}
		</div>
	);
}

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
						options={DUE_LABELS}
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
