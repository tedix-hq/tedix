import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { z } from "zod";
import { WorkspaceListRow } from "./workspace-list-row";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Collection, SectionTitle } from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { WORK_PROGRESS, workProgress } from "@/lib/workspace-work-progress";
import { ItemLink } from "./workspace-work-pickers";
import { canSchedule, dateLabel, label } from "./workspace-work-timeline";

export function WorkspaceWorkList({
	view,
	work,
	attempts,
	epics,
	effectiveEpicId,
	boardGrouping,
	hideEmpty,
	showProjectNames,
	projectName,
	setScheduledItem,
}: {
	view: "list" | "board";
	work: z.infer<typeof WorkItemListRowSchema>[];
	attempts: Parameters<typeof workProgress>[1];
	epics: readonly { id: string; title: string }[];
	effectiveEpicId: string;
	boardGrouping: string;
	hideEmpty: boolean;
	showProjectNames: boolean;
	projectName: (id: string | null) => string;
	setScheduledItem: (item: WorkItem) => void;
}) {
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
	const row = (item: WorkItem) => (
		<WorkspaceListRow key={item.id} className="flex-wrap gap-y-1">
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
							{group.items.length}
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
								{group.items.length}
							</Text>
						</SectionTitle>
						<div className="grid gap-2">
							{group.items.map((item) => (
								<Card key={item.id} size="sm">
									<CardContent className="grid gap-3">
										<ItemLink item={item} />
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
