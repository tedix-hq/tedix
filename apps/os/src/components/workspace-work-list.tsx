import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { z } from "zod";
import { WorkspaceListRow } from "./workspace-list-row";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Checkbox } from "@/components/kumo/checkbox";
import { Empty } from "@/components/kumo/empty";
import { Collection, SectionTitle } from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { workCalendarDay } from "@/lib/work-detail";
import { WORK_PROGRESS, workProgress } from "@/lib/workspace-work-progress";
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
	}: {
		projectId: string;
		epicId: string;
		status: string;
		search: string;
		overdueBefore?: string;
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
		searchTerm !== "";
	const work = items.filter(
		(item) =>
			(effectiveEpicId === "all" ||
				item.epics?.some((epic) => epic.id === effectiveEpicId)) &&
			(status === "all" || workProgress(item, attempts) === status) &&
			item.title.toLocaleLowerCase().includes(searchTerm) &&
			(!overdueBefore || (canSchedule(item) && isOverdue(item, overdueBefore))),
	);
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
	hideEmpty: boolean;
	hasMoreFinished: boolean;
	showProjectNames: boolean;
	projectName: (id: string | null) => string;
	setScheduledItem: (item: WorkItem) => void;
	selectedIds: ReadonlySet<string>;
	onToggleTask: (id: string) => void;
}) {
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
	const row = (item: WorkItem) => (
		<WorkspaceListRow key={item.id} className="flex-wrap gap-y-1">
			{selectTask(item)}
			<div className="min-w-0 flex-1 basis-48">
				<ItemLink item={item} />
				{showProjectNames ? (
					<Text role="label" tone="secondary" className="mt-0.5">
						{projectName(item.projectId)}
					</Text>
				) : null}
			</div>
			<Text role="label" tone="secondary" className="w-16">
				{label(item.priority)}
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
											<ItemLink item={item} />
										</div>
										<WorkDueDate item={item} />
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
										<div className="flex items-center justify-between gap-2">
											<Text role="label" tone="secondary">
												{label(item.priority)}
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
