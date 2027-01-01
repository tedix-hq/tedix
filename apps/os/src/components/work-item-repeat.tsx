import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	dayIn,
	moveDay,
	nextRepeatDay,
	repeatHandoff,
	taskRepeat,
	tediRepeat,
	repeatText,
} from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { DetailFact } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { StopRepeatingDialog } from "@/components/stop-repeating-dialog";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workDate, workStartDay } from "@/lib/work-detail";

/** How this task repeats, with one click each to skip a day, pause or end it. */
export function WorkItemRepeat({
	item,
	maySkip,
	mayEnd,
}: {
	item: WorkItem;
	maySkip: boolean;
	mayEnd: boolean;
}) {
	const client = useQueryClient();
	const [stopping, setStopping] = useState(false);
	const save = useMutation({
		mutationFn: (
			change: Partial<
				Parameters<typeof osApi.workItems.updateSpecification>[0]
			>,
		) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				...change,
			}),
		onSuccess: () => setStopping(false),
		onSettled: () =>
			Promise.all([
				client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				client.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
			]),
	});
	const repeat = taskRepeat(item.metadata);
	const forPerson = !item.executorType || item.executorType === "human";
	const byTedi = tediRepeat(item);
	const handoff = repeatHandoff(item.metadata);
	const previous = item.metadata?.repeatHandoffFrom;
	if ((!repeat || (!forPerson && !byTedi)) && typeof previous !== "string")
		return null;
	const open =
		item.disposition === "proposed" || item.disposition === "accepted";
	const due = item.dueDate?.slice(0, 10);
	const today = repeat && dayIn(repeat.timeZone, new Date());
	const next =
		repeat &&
		today &&
		nextRepeatDay(repeat, "cron" in repeat && due && due > today ? due : today);
	const skip = (next: string) => {
		const start = workStartDay(item.startAt);
		const days =
			start && due ? (Date.parse(next) - Date.parse(due)) / 86_400_000 : 0;
		save.mutate({
			dueDate: next,
			// The server keeps a tedi's start on the due day.
			...(!byTedi && start && days
				? { startAt: `${moveDay(start, days)}T00:00:00.000Z` }
				: {}),
		});
	};
	return (
		<DetailFact label={repeat ? "Repeats" : "Repeat history"}>
			{repeat ? repeatText(repeat) : null}
			{byTedi?.paused ? " · Paused" : ""}
			{handoff ? (
				<Text as="span" className="block">
					{item.disposition === "completed"
						? "Old repeat ended. "
						: "The old repeat ends when this task is finished. "}
					{item.disposition === "completed" ? (
						<Link href={`/work/items/${handoff.nextId}`}>
							First task in the new period
						</Link>
					) : (
						"First task in the new period"
					)}
					: {workDate(handoff.firstDue)} · {repeatText(handoff.repeats)} ·{" "}
					{handoff.repeats.timeZone}.
				</Text>
			) : null}
			{typeof previous === "string" ? (
				<Text as="span" className="block">
					Carried forward from the{" "}
					<Link href={`/work/items/${previous}`}>
						last task in the old period
					</Link>
					.
				</Text>
			) : null}
			{repeat && open && !handoff && !item.handedInAt && (maySkip || mayEnd) ? (
				<span className="flex flex-wrap gap-2 pt-1">
					{next && maySkip && item.disposition === "accepted" ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={() => skip(next)}
						>
							Skip to {workDate(next)}
						</Button>
					) : null}
					{mayEnd && byTedi ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={() =>
								save.mutate({
									planning: { repeatsPaused: byTedi.paused ? null : true },
								})
							}
						>
							{byTedi.paused ? "Resume" : "Pause"}
						</Button>
					) : null}
					{mayEnd ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={() => {
								if (!byTedi)
									return save.mutate({ planning: { repeats: null } });
								save.reset();
								setStopping(true);
							}}
						>
							Stop repeating
						</Button>
					) : null}
				</span>
			) : null}
			<StopRepeatingDialog
				title={stopping ? item.title : null}
				isPending={save.isPending}
				error={save.error}
				onClose={() => {
					setStopping(false);
					save.reset();
				}}
				onConfirm={() => save.mutate({ planning: { repeats: null } })}
			/>
			{save.error && !stopping ? (
				<Text as="span" className="block" tone="error" role="label">
					{errorMessage(
						save.error,
						"That change could not be saved. Try again.",
					)}
				</Text>
			) : null}
		</DetailFact>
	);
}
