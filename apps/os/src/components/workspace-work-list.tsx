import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import {
	WorkItemPrioritySchema,
	type WorkItem,
} from "@tedix/api-contract/schemas/work-item-record";
import type { z } from "zod";
import { WorkspaceListRow } from "./workspace-list-row";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Checkbox } from "@/components/kumo/checkbox";
import { Empty } from "@/components/kumo/empty";
import { Collection, SectionTitle } from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { taskSize } from "@/lib/work-bulk-change";
import { workCalendarDay } from "@/lib/work-detail";
import { workOwnerName } from "@/lib/work-display";
import { WORK_PROGRESS, workProgress } from "@/lib/workspace-work-progress";
import { useWorkPrincipalNames } from "./work-operations-hooks";
import { ItemLink } from "./workspace-work-pickers";
import { WorkDueDate } from "./work-due-date";
import {
	canSchedule,
	dateLabel,
	label,
	TIMELINE_HISTORY_DAYS,
} from "./workspace-work-timeline";
import type { WorkView } from "./workspace-work-toolbar";

type WorkItemListRow = z.infer<typeof WorkItemListRowSchema>;

const priorityOrder = WorkItemPrioritySchema.options;
const dueAt = (item: WorkItem) => {
	const due = Date.parse(item.dueDate ?? item.deadline ?? "");
	return Number.isFinite(due) ? due : Infinity;
};

export function filterWorkspaceWork(
	items: WorkItemListRow[],
	attempts: Parameters<typeof workProgress>[1],
	projectEpics: readonly { id: string; title: string }[],
	{
		projectId,
		epicId,
		status,
		search,
		overdueBefore,
		blockedOnly,
		sort,
	}: {
		projectId: string;
		epicId: string;
		status: string;
		search: string;
		overdueBefore?: string;
		blockedOnly: boolean;
		sort: string;
	},
) {
	const epics = [
		...new Map(
			[...projectEpics, ...items.flatMap((item) => item.epics ?? [])].map(
				({ id, title }) => [id, { id, title }],
			),
		).values(),
	].sort((a, b) => a.title.localeCompare(b.title));
	const effectiveEpicId = epics.some((epic) => epic.id === epicId)
		? epicId
		: "all";
	const searchTerm = search.trim().toLocaleLowerCase();
	const hasFilters =
		projectId !== "all" ||
		effectiveEpicId !== "all" ||
		status !== "all" ||
		Boolean(overdueBefore) ||
		blockedOnly ||
		searchTerm !== "";
	const work = items.filter(
		(item) =>
			(effectiveEpicId === "all" ||
				item.epics?.some((epic) => epic.id === effectiveEpicId)) &&
			(status === "all" || workProgress(item, attempts) === status) &&
			(!blockedOnly || Boolean(item.blockers?.length)) &&
			item.title.toLocaleLowerCase().includes(searchTerm) &&
			(!overdueBefore || (canSchedule(item) && isOverdue(item, overdueBefore))),
	);
	if (sort === "priority") {
		work.sort(
			(a, b) =>
				priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority),
		);
	} else if (sort === "deadline") {
		work.sort((a, b) => {
			const first = dueAt(a);
			const second = dueAt(b);
			return first === second ? 0 : first - second;
		});
	}
	return { work, epics, effectiveEpicId, hasFilters };
}

function isOverdue(item: WorkItem, today: string) {
	const due = workCalendarDay(item.dueDate ?? item.deadline);
	return due !== "" && due < today;
}

export function WorkspaceWorkEmpty({
	view,
	hasFilters,
	onClearFilters,
}: {
	view: WorkView;
	hasFilters: boolean;
	onClearFilters: () => void;
}) {
	return (
		<Empty
			appearance="quiet"
			title={
				hasFilters
					? "No work matches these filters."
					: view === "timeline"
						? `No open work or work finished in the last ${TIMELINE_HISTORY_DAYS} days.`
						: "No work in the linked projects yet."
			}
		>
			{hasFilters && (
				<Button size="sm" variant="outline" onClick={onClearFilters}>
					Clear filters
				</Button>
			)}
		</Empty>
	);
}

export function WorkspaceWorkList({
	view,
	work,
	attempts,
	epics,
	effectiveEpicId,
	boardGrouping,
	sort,
	hideEmpty,
	hasMoreFinished,
	showProjectNames,
	projectName,
	setScheduledItem,
	selectedIds,
	onToggleTask,
}: {
	view: "list" | "board";
	work: WorkItemListRow[];
	attempts: Parameters<typeof workProgress>[1];
	epics: readonly { id: string; title: string }[];
	effectiveEpicId: string;
	boardGrouping: string;
	sort: string;
	hideEmpty: boolean;
	hasMoreFinished: boolean;
	showProjectNames: boolean;
	projectName: (id: string | null) => string;
	setScheduledItem: (item: WorkItem) => void;
	selectedIds: ReadonlySet<string>;
	onToggleTask: (id: string) => void;
}) {
	const principalNames = useWorkPrincipalNames(
		view === "board" && boardGrouping === "owner" ? work[0]?.orgId : undefined,
	);
	// Finished Work is loaded a page at a time, so its count can be partial.
	const count = (items: WorkItem[]) =>
		hasMoreFinished && items.some((item) => !canSchedule(item))
			? `${items.length}+`
			: items.length;
	const groups = WORK_PROGRESS.map((disposition) => ({
		disposition,
		items: work.filter((item) => workProgress(item, attempts) === disposition),
	}));
	const boardGroups =
		boardGrouping === "epic"
			? [
					...epics
						.filter(
							(epic) =>
								effectiveEpicId === "all" || epic.id === effectiveEpicId,
						)
						.map((epic) => ({
							id: epic.id,
							title: epic.title,
							items: work.filter((item) =>
								item.epics?.some((membership) => membership.id === epic.id),
							),
						})),
					...(effectiveEpicId === "all"
						? [
								{
									id: "none",
									title: "No work group",
									items: work.filter((item) => !item.epics?.length),
								},
							]
						: []),
				]
			: boardGrouping === "owner"
				? [
						...Map.groupBy(work, (item) =>
							item.accountableOwnerId
								? `${item.accountableOwnerType}:${item.accountableOwnerId}`
								: "unassigned",
						),
					]
						.map(([id, items]) => ({
							id,
							title: workOwnerName(
								items[0]!.accountableOwnerType,
								items[0]!.accountableOwnerId,
								principalNames,
							),
							items,
						}))
						.sort(
							(a, b) =>
								Number(a.id === "unassigned") - Number(b.id === "unassigned") ||
								a.title.localeCompare(b.title),
						)
				: groups.map((group) => ({
						id: group.disposition,
						title: label(group.disposition),
						items: group.items,
					}));
	const selectTask = (item: WorkItem) => (
		<Checkbox
			aria-label={`Select ${item.title}`}
			checked={selectedIds.has(item.id)}
			onCheckedChange={() => onToggleTask(item.id)}
		/>
	);
	const rowDetails = (item: WorkItemListRow) => (
		<>
			<ItemLink item={item} />
			{showProjectNames ? (
				<Text role="label" tone="secondary" className="mt-0.5">
					{projectName(item.projectId)}
				</Text>
			) : null}
			{item.blockers?.map((blocker) => (
				<Text key={blocker.id} role="caption" tone="secondary">
					Blocked by{" "}
					<Link
						href={`/work/items/${blocker.id}`}
						className="[overflow-wrap:anywhere]"
					>
						{blocker.title}
					</Link>
				</Text>
			))}
		</>
	);
	const statusLabel = (item: WorkItem) => (
		<Text role="caption" tone="secondary">
			{label(workProgress(item, attempts))}
		</Text>
	);
	const priorityAndSize = (item: WorkItemListRow) =>
		[item.priority, taskSize(item)].filter(Boolean).map(label).join(" · ");
	const row = (item: WorkItemListRow) => (
		<WorkspaceListRow key={item.id} className="flex-wrap gap-y-1">
			{selectTask(item)}
			<div className="min-w-0 flex-1 basis-48">{rowDetails(item)}</div>
			{sort !== "default" && statusLabel(item)}
			<Text role="label" tone="secondary" className="min-w-16">
				{priorityAndSize(item)}
			</Text>
			<WorkDueDate item={item} />
			{canSchedule(item) ? (
				<Button
					size="sm"
					variant="ghost"
					aria-label={`Schedule ${item.title}`}
					onClick={() => setScheduledItem(item)}
				>
					{item.startAt ? dateLabel(item.startAt) : "Schedule"}
				</Button>
			) : (
				<Text role="caption" tone="secondary">
					{item.startAt ? dateLabel(item.startAt) : "Unscheduled"}
				</Text>
			)}
		</WorkspaceListRow>
	);

	if (view === "list" && sort !== "default") {
		return <Collection aria-label="Sorted work">{work.map(row)}</Collection>;
	}

	return view === "list" ? (
		groups
			.filter((group) => group.items.length)
			.map((group) => (
				<section key={group.disposition} aria-label={label(group.disposition)}>
					<SectionTitle className="mb-2">
						{label(group.disposition)}{" "}
						<Text as="span" role="label" tone="secondary" className="ml-1">
							{count(group.items)}
						</Text>
					</SectionTitle>
					<Collection aria-label={label(group.disposition)}>
						{group.items.map(row)}
					</Collection>
				</section>
			))
	) : (
		<div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:overflow-x-auto sm:pb-3">
			{boardGroups
				.filter((group) => !hideEmpty || group.items.length)
				.map((group) => (
					<section
						key={group.id}
						className="min-w-0 w-full sm:w-72 sm:shrink-0"
						aria-label={group.title}
					>
						<SectionTitle className="mb-3 [overflow-wrap:anywhere]">
							{group.title}{" "}
							<Text as="span" role="label" tone="secondary" className="ml-1">
								{count(group.items)}
							</Text>
						</SectionTitle>
						<div className="grid gap-2">
							{group.items.map((item) => (
								<Card key={item.id} size="sm">
									<CardContent className="grid gap-3">
										<div className="flex items-start gap-2">
											{selectTask(item)}
											<div className="min-w-0">
												{rowDetails(item)}
												{boardGrouping === "owner" && statusLabel(item)}
											</div>
										</div>
										<WorkDueDate item={item} />
										<div className="flex items-center justify-between gap-2">
											<Text role="label" tone="secondary">
												{priorityAndSize(item)}
											</Text>
											{canSchedule(item) ? (
												<Button
													size="sm"
													variant="ghost"
													aria-label={`Schedule ${item.title}`}
													onClick={() => setScheduledItem(item)}
												>
													{item.startAt ? dateLabel(item.startAt) : "Schedule"}
												</Button>
											) : (
												<Text role="caption" tone="secondary">
													{item.startAt
														? dateLabel(item.startAt)
														: "Unscheduled"}
												</Text>
											)}
										</div>
									</CardContent>
								</Card>
							))}
							{!group.items.length ? (
								<Text role="caption" tone="secondary">
									No work
								</Text>
							) : null}
						</div>
					</section>
				))}
		</div>
	);
}
