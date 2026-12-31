import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import { useContext } from "react";
import type { z } from "zod";
import { LoadError } from "@/components/kumo/alert";
import { useHomeOutageCovers } from "@/lib/home-outage";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { sentenceCase } from "@/lib/format";
import { dayKey } from "@/lib/time";
import { useToday } from "@/lib/use-today";
import {
	isWorkLate,
	workCalendarDay,
	workDate,
	workDue,
	workStartDay,
} from "@/lib/work-detail";
import { workHref } from "@/lib/work-home-search";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type WorkItemListRow = z.infer<typeof WorkItemListRowSchema>;

const SHOWN = 10;

/** Tasks without a date come after every dated one. */
function dueDay(item: WorkItemListRow): string {
	return workCalendarDay(item.dueDate ?? item.deadline) || "9999";
}

function taskNote(item: WorkItemListRow): string | null {
	if (item.disposition === "proposed")
		return germanCopy("Waiting to be accepted", "Wartet auf Annahme");
	const due = item.dueDate ?? item.deadline;
	const start = workStartDay(item.startAt);
	return (
		sentenceCase(
			[
				humanHandInStep(item)?.changes
					? germanCopy(
							"Sent back for changes",
							"Zur Überarbeitung zurückgegeben",
						)
					: null,
				item.readiness?.state === "dependencies_blocked"
					? germanCopy(
							"Waiting for another task",
							"Wartet auf eine andere Aufgabe",
						)
					: null,
				start > dayKey(new Date().toISOString())
					? `Starts ${workDate(start)}`
					: null,
				due ? workDue(due) : null,
			]
				.filter(Boolean)
				.join(" · "),
		) || null
	);
}

/**
 * Accepted tasks a person has to do themselves, and the ones they suggested
 * that still wait for a decision, in the order they are due. Absent when there are none.
 */
export function YourTasksCard() {
	const viewerId = useContext(WorkActorOwnerContext);
	const tasks = useQuery({
		...workItemListQueryOptions({
			accountableOwnerId: viewerId,
			disposition: "accepted",
			executorType: "human",
			includeReadiness: true,
			limit: 100,
		}),
		enabled: Boolean(viewerId),
	});
	// Owners and admins decide on suggestions themselves, under Needs you.
	const isMember = useOsOperationalContext().data?.authority?.role === "member";
	const suggested = useQuery({
		...workItemListQueryOptions({
			accountableOwnerId: viewerId,
			disposition: "proposed",
			limit: 5,
		}),
		enabled: Boolean(viewerId) && isMember,
	});
	useToday();
	const mine = (tasks.data?.data ?? [])
		.filter((item) => !item.handedInAt)
		.sort((a, b) => dueDay(a).localeCompare(dueDay(b)));
	const open = [
		...mine.slice(0, SHOWN),
		...((isMember && suggested.data?.data) || []),
	];
	const covered = useHomeOutageCovers(tasks.error);
	const showError = tasks.isError && !covered;
	if (!showError && open.length === 0) return null;
	return (
		<LayerCard>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy("Your tasks", "Deine Aufgaben")}
				</Text>
				<Link
					variant="navigation"
					href={workHref({ tab: "planned", due: "week" })}
				>
					{germanCopy("Due in the team", "Im Team fällig")}
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{showError ? (
					<LoadError
						title={germanCopy(
							"Your tasks could not be loaded",
							"Deine Aufgaben konnten nicht geladen werden",
						)}
						error={tasks.error}
						retrying={tasks.isFetching}
						onRetry={tasks.refetch}
					/>
				) : (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{open.map((item) => (
							<li key={item.id} className="min-w-0">
								<Link
									href={`/work/items/${item.id}`}
									variant="collection"
									className="flex w-full min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-none px-4 py-2.5"
								>
									<Text
										as="span"
										role="control"
										className="min-w-0 wrap-anywhere"
									>
										{item.title}
									</Text>
									{taskNote(item) ? (
										<Text
											as="span"
											role="label"
											tone={isWorkLate(item) ? "error" : "secondary"}
										>
											{taskNote(item)}
										</Text>
									) : null}
								</Link>
							</li>
						))}
						{mine.length > SHOWN ? (
							<li className="px-4 py-2.5">
								<Link
									href={workHref({
										tab: "planned",
										owner: viewerId,
										executor: "human",
									})}
								>
									{tasks.data?.pagination.hasMore
										? germanCopy("All your tasks", "Alle deine Aufgaben")
										: `All ${mine.length} of your tasks`}
								</Link>
							</li>
						) : null}
					</ul>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
