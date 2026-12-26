import { useQuery } from "@tanstack/react-query";
import { type WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { FunnelSimple } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { WORK_EXECUTOR_LABELS } from "@tedix/api-contract/utils/work-executor-label";
import {
	PRIORITY_LABELS,
	WAIT_LABELS,
	type WorkItemsFilters,
} from "@/components/work-items-columns";
import {
	projectDetailQueryOptions,
	projectListQueryOptions,
} from "@/lib/query-options/projects";
import { WorkGroupSelect } from "./work-group-select";
import { OS_COPY } from "@/shared/os-copy";

const READINESS_FILTER_LABELS = {
	ready: "Ready to start",
	not_ready: "Cannot start yet",
} as const;
const ALL = "all";

function FilterSelect<T extends string>({
	label,
	value,
	options,
	onChange,
	className,
	showLabel = false,
	anyLabel,
}: {
	label: string;
	value: T | undefined;
	options: Record<T, string>;
	onChange: (value: T | undefined) => void;
	className?: string;
	/** A visible label above the control; the toolbar row relies on aria-label. */
	showLabel?: boolean;
	anyLabel?: string;
}) {
	const id = useId();
	const items = { [ALL]: anyLabel ?? `Any ${label.toLowerCase()}`, ...options };
	const select = (
		<Select
			value={value ?? ALL}
			items={items}
			onValueChange={(next) =>
				onChange(!next || next === ALL ? undefined : (next as T))
			}
		>
			<SelectTrigger
				id={id}
				aria-label={showLabel ? undefined : label}
				className={className ?? "w-full"}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{Object.entries<string>(items).map(([key, text]) => (
					<SelectItem key={key} value={key}>
						{text}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
	if (!showLabel) return select;
	return (
		<div className="grid min-w-0 gap-1">
			<Label htmlFor={id}>{label}</Label>
			{select}
		</div>
	);
}

/** The title box keeps what was typed and writes the URL once typing pauses. */
export function TitleSearch({
	value,
	onChange,
	includeReason = false,
}: {
	value: string | undefined;
	onChange: (q: string | undefined) => void;
	includeReason?: boolean;
}) {
	const [text, setText] = useState(value ?? "");
	useEffect(() => setText(value ?? ""), [value]);
	useEffect(() => {
		const next = text.trim() || undefined;
		if (next === (value?.trim() || undefined)) return;
		const timer = setTimeout(() => onChange(next), 300);
		return () => clearTimeout(timer);
	}, [text, value, onChange]);
	return (
		<SearchInput
			aria-label={
				includeReason ? "Search by title or reason" : OS_COPY.work.searchTitle
			}
			placeholder={
				includeReason ? "Title or reason" : OS_COPY.work.searchTitlePlaceholder
			}
			maxLength={200}
			containerClassName="w-full"
			value={text}
			onChange={(event) => setText(event.target.value)}
		/>
	);
}

/** "2 ready to start · 119 cannot start yet", from the check runners use. */
export function readinessSummary(counts: {
	ready: number;
	notReady: number;
	truncated: boolean;
}): string {
	return `${counts.ready} ready to start · ${counts.notReady} cannot start yet${counts.truncated ? " (first 500 checked)" : ""}`;
}

/** Proposals waiting in triage: in one project's queue, or in every queue. */
export function triageCount(
	triage:
		| { pagination: { total: number }; queues: readonly { count: number }[] }
		| undefined,
	project: string | undefined,
): number {
	if (!triage) return 0;
	return project
		? triage.pagination.total
		: triage.queues.reduce((sum, queue) => sum + queue.count, 0);
}

/** How many proposals the default list leaves out, with the way to them. */
export function TriageLink({
	count,
	project,
}: {
	count: number;
	project?: string;
}) {
	if (!count) return null;
	const search = new URLSearchParams({ tab: "needs-you", type: "proposed" });
	if (project) search.set("project", project);
	return (
		<Link href={`/work?${search}`}>
			{count} proposed {count === 1 ? "task waits" : "tasks wait"} for a
			decision
		</Link>
	);
}

const KIND_LABELS = Object.fromEntries(
	WorkItemKindSchema.options.map((kind) => [kind, OS_COPY.work.kinds[kind]]),
) as Record<WorkItem["workKind"], string>;

/** Keeps one project's Work. */
export function WorkProjectFilter({
	project,
	onChange,
	className,
}: {
	project: string | undefined;
	onChange: (project: string | undefined) => void;
	className?: string;
}) {
	const projects = useQuery(projectListQueryOptions(100));
	const names = Object.fromEntries(
		(projects.data?.data ?? []).map((row) => [row.id, row.name]),
	);
	// The list holds the first 100; a link can name a later project.
	const unlisted = Boolean(project && projects.data && !names[project]);
	const selected = useQuery({
		...projectDetailQueryOptions(project ?? ""),
		enabled: unlisted,
	});
	return (
		<FilterSelect
			label={OS_COPY.work.project}
			value={project}
			options={
				project && !names[project]
					? { ...names, [project]: selected.data?.name ?? "Selected project" }
					: names
			}
			className={className}
			onChange={onChange}
		/>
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
	change,
}: {
	filters: WorkItemsFilters;
	done: boolean;
	statuses: readonly WorkItem["disposition"][];
	owners: Record<string, string>;
	sharedFilters: boolean;
	change: (next: Partial<WorkItemsFilters>) => void;
}) {
	const [open, setOpen] = useState(false);
	const active = [
		done ? filters.status === "cancelled" : filters.status,
		filters.priority,
		filters.owner,
		filters.executor,
		sharedFilters ? undefined : filters.group,
		done ? undefined : filters.readiness,
		done ? undefined : filters.waitingFor,
	].filter(Boolean).length;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<Button
						variant={active ? "secondary" : "outline"}
						className="max-lg:col-span-2 max-lg:w-full"
					/>
				}
			>
				<FunnelSimple aria-hidden size={14} />
				{active ? `Filters (${active})` : "Filters"}
			</PopoverTrigger>
			<PopoverContent align="end" className="grid w-72 gap-3 p-3">
				<FilterSelect
					showLabel
					label={OS_COPY.work.status}
					value={filters.status}
					options={
						{
							...(done ? {} : { open: "Open" }),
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
				{sharedFilters ? null : (
					<WorkGroupSelect
						value={filters.group}
						onChange={(group) => change({ group })}
					/>
				)}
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
