import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { workOwnerName } from "@/lib/work-display";
import { workRefreshOptions } from "@/lib/work-refresh";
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
						{germanCopy(
							"Tasks from this document",
							"Aufgaben aus diesem Dokument",
						)}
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

function SourceTaskList({ outputId }: { outputId: string }) {
	const tasks = useInfiniteQuery(
		osQuery.workItems.list.infiniteOptions({
			...workRefreshOptions,
			input: (offset: number) => ({
				sourceDocumentId: outputId,
				excludeDisposition: "cancelled",
				limit: 25,
				offset,
			}),
			initialPageParam: 0,
			getNextPageParam: ({ data, pagination }) =>
				pagination.hasMore ? pagination.offset + data.length : undefined,
			refetchOnMount: "always",
		}),
	);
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
							{item.disposition === "completed" && (
								<Text as="span" role="caption" tone="secondary">
									{germanCopy("Completed", "Erledigt")}
								</Text>
							)}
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
