import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkCase } from "@tedix/api-contract/schemas/work-cases";
import type { CSSProperties } from "react";
import type { z } from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ItemLink } from "./workspace-work-pickers";
import { WorkDueDate } from "./work-due-date";
import {
	canSchedule,
	dateLabel,
	DAY,
	timelineBar,
} from "./workspace-work-timeline";

export function WorkspaceWorkTimeline({
	work,
	today,
	datedEpics,
	setScheduledItem,
}: {
	work: z.infer<typeof WorkItemListRowSchema>[];
	today: number;
	datedEpics: WorkCase[];
	setScheduledItem: (item: WorkItem) => void;
}) {
	const bars = work.map((item) => timelineBar(item, today));
	const rangeStart = bars.length
		? bars.reduce((min, bar) => Math.min(min, bar.start), Infinity)
		: today;
	const rangeEnd = bars.reduce(
		(max, bar) => Math.max(max, bar.end),
		rangeStart + 7 * DAY,
	);
	const span = rangeEnd - rangeStart;
	return (
		<>
			{bars.length ? (
				<Surface
					render={<section />}
					aria-label="Work timeline"
					className="min-w-0"
				>
					<div className="hidden grid-cols-[16rem_minmax(0,1fr)] border-b border-kumo-line sm:grid">
						<Text role="label" tone="secondary" className="p-3">
							Work timeline
						</Text>
						<div className="grid grid-cols-7 border-l border-kumo-line">
							{Array.from({ length: 7 }, (_, index) => (
								<Text
									role="label"
									tone="secondary"
									key={index}
									className="border-l border-kumo-line px-2 py-3 first:border-l-0"
								>
									{dateLabel(rangeStart + (span * index) / 7)}
								</Text>
							))}
						</div>
					</div>
					{bars.map(({ item, start, end, actual, attemptStart, dates }) => (
						<div
							key={item.id}
							className="grid min-w-0 gap-2 border-b border-kumo-line p-3 last:border-b-0 sm:grid-cols-[16rem_minmax(0,1fr)] sm:gap-0 sm:p-0"
							style={
								{
									"--timeline-start": `${((start - rangeStart) / span) * 100}%`,
									"--timeline-width": `${((end - start) / span) * 100}%`,
								} as CSSProperties
							}
						>
							<div className="min-w-0 sm:p-3">
								<ItemLink item={item} />
								<Text role="caption" tone="secondary">
									{dates}
								</Text>
								<div>
									<WorkDueDate item={item} />
								</div>
								{canSchedule(item) ? (
									<Button
										variant="ghost"
										size="xs"
										aria-label={`Schedule ${item.title}`}
										onClick={() => setScheduledItem(item)}
									>
										{actual ? "Schedule" : "Edit dates"}
									</Button>
								) : null}
							</div>
							<div
								aria-hidden="true"
								className="relative min-h-4 min-w-0 sm:border-l sm:border-kumo-line sm:bg-[linear-gradient(to_right,var(--color-kumo-line)_1px,transparent_1px)] sm:bg-[size:14.285714%_100%]"
							>
								<div
									className={`absolute top-1/2 left-[var(--timeline-start)] h-4 w-[var(--timeline-width)] min-w-1 -translate-y-1/2 rounded-sm ${actual ? "border border-dashed border-kumo-contrast bg-kumo-fill" : "bg-kumo-contrast"}`}
								>
									{attemptStart !== undefined &&
									attemptStart >= start &&
									attemptStart < end ? (
										<span
											className="absolute inset-y-0 w-0.5 bg-kumo-contrast"
											style={{
												left: `${((attemptStart - start + DAY / 2) / (end - start)) * 100}%`,
											}}
										/>
									) : null}
								</div>
							</div>
						</div>
					))}
				</Surface>
			) : null}
			{datedEpics.length ? (
				<div className="flex flex-wrap gap-2" data-timeline-epics>
					{datedEpics.map((epic) => (
						<Badge key={epic.id} variant="outline">
							◆ {epic.title} · {dateLabel(epic.targetResolutionAt!)}
						</Badge>
					))}
				</div>
			) : null}
		</>
	);
}
