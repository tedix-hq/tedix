import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	dayIn,
	moveDay,
	nextRepeatDay,
	taskRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { Button } from "@/components/kumo/button";
import { DetailFact } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { repeatText } from "@/lib/task-repeat-words";
import { workDate, workStartDay } from "@/lib/work-detail";

/** How this task repeats, with one click each to skip a day or to end it. */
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
	if (!repeat || !forPerson) return null;
	const open =
		item.disposition === "proposed" || item.disposition === "accepted";
	const due = item.dueDate?.slice(0, 10);
	const today = dayIn(repeat.timeZone, new Date());
	const next = nextRepeatDay(
		repeat,
		"cron" in repeat && due && due > today ? due : today,
	);
	const skip = () => {
		const start = workStartDay(item.startAt);
		const days =
			start && due ? (Date.parse(next) - Date.parse(due)) / 86_400_000 : 0;
		save.mutate({
			dueDate: next,
			...(start && days
				? { startAt: `${moveDay(start, days)}T00:00:00.000Z` }
				: {}),
		});
	};
	return (
		<DetailFact label="Repeats">
			{repeatText(repeat)}
			{open && !item.handedInAt && (maySkip || mayEnd) ? (
				<span className="flex flex-wrap gap-2 pt-1">
					{maySkip && item.disposition === "accepted" ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={skip}
						>
							Skip to {workDate(next)}
						</Button>
					) : null}
					{mayEnd ? (
						<Button
							size="sm"
							variant="outline"
							disabled={save.isPending}
							onClick={() => save.mutate({ planning: { repeats: null } })}
						>
							Stop repeating
						</Button>
					) : null}
				</span>
			) : null}
			{save.error ? (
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
