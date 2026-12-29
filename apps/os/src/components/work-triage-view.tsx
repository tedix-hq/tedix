import { useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { Empty } from "@/components/kumo/empty";
import { Label } from "@/components/kumo/label";
import { PageToolbar } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { NeedsProjectSection } from "@/components/needs-project";
import { TriageDialog } from "@/components/triage-dialog";
import {
	NO_PROJECT,
	triageQueueOptions,
	type TriageExit,
	type TriageItem,
} from "@/components/triage-options";
import { TriageTable } from "@/components/triage-table";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import {
	WorkListSkeleton,
	WorkReadFailure,
	WorkSectionIntro,
} from "@/components/work-surface-primitives";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workTriageQueryOptions } from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Work → Needs you → Proposed work: one queue at a time. */
export function WorkTriageView({
	project,
	onProjectChange,
}: {
	project: string | undefined;
	onProjectChange: (project: string | undefined) => void;
}) {
	const queueId = useId();
	const queue = useQuery(workTriageQueryOptions(project));
	const projects = useQuery(projectListQueryOptions(100));
	const viewer = useQuery(userProfileQueryOptions());
	const role = useOsOperationalContext().data?.authority?.role;
	const [deciding, setDeciding] = useState<{
		exit: TriageExit;
		item: TriageItem;
	} | null>(null);
	const projectNames = useMemo(
		() =>
			new Map(
				(projects.data?.data ?? []).map((entry) => [entry.id, entry.name]),
			),
		[projects.data],
	);
	const items = queue.data?.data ?? [];
	const principalNames = useWorkPrincipalNames(items[0]?.orgId);
	const options = triageQueueOptions(
		queue.data?.queues ?? [],
		projectNames,
		project,
	);
	const total = queue.data?.pagination.total ?? 0;
	const snoozed = queue.data?.snoozed ?? 0;
	// The API lets an organization owner or admin decide for any Work Item.
	const mayDecide = role === "owner" || role === "admin";
	return (
		<>
			<WorkSectionIntro
				description={
					mayDecide
						? "Tasks that people and agents suggest. Accept or decline each one, mark it as a duplicate, or snooze it."
						: "Tasks that people and agents suggest. An organization owner or admin accepts or declines each one. Until then, open a task to read it or add a comment. You can also change or withdraw your own."
				}
			/>
			<PageToolbar className="grid gap-1 sm:max-w-sm">
				<Label htmlFor={queueId}>Queue</Label>
				<Select
					value={project ?? NO_PROJECT}
					items={Object.fromEntries(
						options.map((option) => [option.value, option.label]),
					)}
					onValueChange={(next) =>
						onProjectChange(!next || next === NO_PROJECT ? undefined : next)
					}
				>
					<SelectTrigger id={queueId} className="w-full">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{options.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</PageToolbar>
			{queue.isPending ? (
				<WorkListSkeleton rows={6} label="Loading proposed work" />
			) : queue.isError && !items.length ? (
				<WorkReadFailure
					title="Proposed work unavailable"
					error={queue.error}
					onRetry={() => queue.refetch()}
					retrying={queue.isRefetching}
				/>
			) : items.length ? (
				<TriageTable
					items={items}
					projectNames={projectNames}
					principalNames={principalNames}
					onExit={
						mayDecide ? (exit, item) => setDeciding({ exit, item }) : undefined
					}
				/>
			) : (
				<Empty
					title={
						project
							? "Nothing waits in this project"
							: "No proposals without a project"
					}
				/>
			)}
			<Text tone="secondary" aria-live="polite">
				{total > items.length
					? `Showing the first ${items.length} of ${total} waiting. `
					: `${total} waiting. `}
				{snoozed ? `${snoozed} snoozed.` : null}
			</Text>
			<NeedsProjectSection projectNames={projectNames} mayMove={mayDecide} />
			{deciding ? (
				<TriageDialog
					key={`${deciding.exit}:${deciding.item.id}`}
					exit={deciding.exit}
					item={deciding.item}
					projectNames={projectNames}
					viewerId={viewer.data?.id}
					onClose={() => setDeciding(null)}
				/>
			) : null}
		</>
	);
}
