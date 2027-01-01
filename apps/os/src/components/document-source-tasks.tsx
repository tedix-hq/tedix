import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import type { DocSourceTask } from "@/lib/doc-task-draft";
import {
	workItemAttemptsQueryOptions,
	workItemDetailQueryOptions,
} from "@/lib/query-options/work-detail";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { workItemPrimaryAction } from "./work-item-primary-action";
import { workOwnerName } from "@/lib/work-display";
import { workRefreshOptions } from "@/lib/work-refresh";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import { WorkDueDate } from "./work-due-date";
import { useWorkPrincipalNames } from "./work-operations-hooks";

export function DocumentSourceTasks({
	outputId,
	open,
	onClose,
}: {
	outputId: string;
	open: boolean;
	onClose: () => void;
}) {
	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{germanCopy("Document tasks", "Dokumentaufgaben")}
					</DialogTitle>
					<DialogDescription>
						{germanCopy(
							"Open a task to see its details in Work.",
							"Öffne eine Aufgabe, um ihre Details in Work zu sehen.",
						)}
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<SourceTaskList outputId={outputId} />
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

function useSourceTasks(
	outputId: string | undefined,
	includeCancelled = false,
) {
	return useInfiniteQuery(
		osQuery.workItems.list.infiniteOptions({
			...workRefreshOptions,
			input: (offset: number) => ({
				sourceDocumentId: outputId,
				...(includeCancelled
					? {}
					: { excludeDisposition: "cancelled" as const }),
				limit: 25,
				offset,
			}),
			enabled: !!outputId,
			initialPageParam: 0,
			getNextPageParam: ({ data, pagination }) =>
				pagination.hasMore ? pagination.offset + data.length : undefined,
			refetchOnMount: "always",
		}),
	);
}

const noTasks: readonly DocSourceTask[] = [];

export function useDocumentRowTasks(outputId: string | undefined) {
	const { data, hasNextPage, isFetching, isError, fetchNextPage } =
		useSourceTasks(outputId, true);
	useEffect(() => {
		if (outputId && hasNextPage && !isFetching && !isError)
			void fetchNextPage();
	}, [outputId, hasNextPage, isFetching, isError, fetchNextPage]);
	// Wait until all pages are available before assuming a title is unique.
	return useMemo(() => {
		if (!outputId || !data || hasNextPage || isError) return noTasks;
		return data.pages.flatMap((page) =>
			page.data.map(({ id, title, disposition }) => ({
				id,
				title,
				status: OS_COPY.work.dispositions[disposition],
			})),
		);
	}, [outputId, data, hasNextPage, isError]);
}

function SourceTaskList({ outputId }: { outputId: string }) {
	const tasks = useSourceTasks(outputId);
	const items = tasks.data?.pages.flatMap((page) => page.data) ?? [];
	const names = useWorkPrincipalNames(items[0]?.orgId);
	if (tasks.isPending)
		return (
			<Text role="body" aria-live="polite">
				{germanCopy("Loading tasks…", "Aufgaben werden geladen…")}
			</Text>
		);
	if (tasks.isError)
		return (
			<div role="alert" className="flex flex-wrap items-center gap-2">
				<Text role="body">
					{germanCopy(
						"Tasks could not be loaded.",
						"Aufgaben konnten nicht geladen werden.",
					)}
				</Text>
				<Button
					size="sm"
					variant="outline"
					onClick={() => void tasks.refetch()}
				>
					{germanCopy("Try again", "Erneut versuchen")}
				</Button>
			</div>
		);
	if (!items.length)
		return (
			<Text role="body">
				{germanCopy(
					"No current tasks from this document.",
					"Keine aktuellen Aufgaben aus diesem Dokument.",
				)}
			</Text>
		);
	return (
		<>
			<ul className="divide-y divide-kumo-hairline">
				{items.map((item) => (
					<li key={item.id} className="flex flex-col gap-1 py-3">
						<Link
							href={`/work/items/${item.id}`}
							variant="record"
							className="w-fit max-w-full wrap-anywhere"
						>
							{item.title}
						</Link>
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 wrap-anywhere">
							<Text as="span" role="caption" tone="secondary">
								{germanCopy("Owner:", "Verantwortlich:")}{" "}
								{workOwnerName(
									item.accountableOwnerType,
									item.accountableOwnerId,
									names,
								)}
							</Text>
							{item.dueDate || item.deadline ? (
								<WorkDueDate item={item} />
							) : (
								<Text as="span" role="caption" tone="secondary">
									{germanCopy("No due date", "Kein Fälligkeitsdatum")}
								</Text>
							)}
							<Text as="span" role="caption" tone="secondary">
								{OS_COPY.work.dispositions[item.disposition]}
							</Text>
						</div>
					</li>
				))}
			</ul>
			{tasks.hasNextPage && (
				<Button
					size="sm"
					variant="outline"
					disabled={tasks.isFetchingNextPage}
					onClick={() => void tasks.fetchNextPage()}
				>
					{germanCopy("Show more tasks", "Weitere Aufgaben anzeigen")}
				</Button>
			)}
		</>
	);
}

/** Open the same Work actions from a source row, under the caller's Work access. */
export function DocumentRowTask({
	taskId,
	open,
	onClose,
}: {
	taskId: string;
	open: boolean;
	onClose: () => void;
}) {
	const detail = useQuery({
		...workItemDetailQueryOptions(taskId),
		enabled: open,
	});
	const attempts = useQuery({
		...workItemAttemptsQueryOptions(taskId),
		enabled: open,
	});
	const role = useOsOperationalContext().data?.authority?.role;
	const task = detail.isSuccess ? detail.data.workItem : undefined;
	const primaryAction =
		detail.isSuccess && attempts.isSuccess
			? workItemPrimaryAction(
					detail.data,
					attempts.data.data[0],
					true,
					role === "owner" || role === "admin",
				).primaryAction
			: null;
	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{task?.title ?? germanCopy("Task", "Aufgabe")}
					</DialogTitle>
					<DialogDescription>
						{task
							? OS_COPY.work.dispositions[task.disposition]
							: detail.isError
								? germanCopy(
										"This task could not be opened.",
										"Diese Aufgabe konnte nicht geöffnet werden.",
									)
								: germanCopy("Loading task…", "Aufgabe wird geladen…")}
					</DialogDescription>
				</DialogHeader>
				{task && (
					<DialogFooter>
						<Link href={`/work/items/${task.id}`} variant="record">
							{germanCopy("Open in Work", "In Arbeit öffnen")}
						</Link>
						{primaryAction}
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}
