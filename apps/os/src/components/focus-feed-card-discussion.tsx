import { commentTaskFiles } from "@tedix/api-contract/schemas/task-files";
import { useContext, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import { resolveWorkContributor, workActorReference } from "@/lib/work-actor";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "./work-actor-avatar";
import { TaskFileList } from "./task-files";
import { WorkItemCommentComposer } from "./work-item-comment-composer";
import { ListSkeleton } from "./list-skeleton";
import { LoadError } from "./kumo/alert";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import {
	Sheet,
	SheetContent,
	SheetTitle,
	SheetDescription,
} from "./kumo/sheet";
import { Text } from "./kumo/text";

export function FeedCardDiscussion({
	itemId,
	headline,
	open,
	onOpenChange,
	trigger,
}: {
	itemId: string;
	headline: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	trigger: HTMLButtonElement;
}) {
	const list = useRef<HTMLDivElement>(null);
	const followLatest = useRef(true);
	const [start, setStart] = useState<number | null>(null);
	const detail = useQuery({
		...workItemDetailQueryOptions(itemId),
		enabled: open,
	});
	const directory = useContext(WorkActorDirectoryContext);
	const replies = detail.data?.comments ?? [];
	useEffect(() => {
		if (!open || !detail.data || !list.current) return;
		if (start === null) setStart(Math.max(0, replies.length - 5));
		if (followLatest.current)
			list.current.scrollTop = list.current.scrollHeight;
	}, [open, detail.data, replies.length, start]);
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				keepMounted
				size="md"
				finalFocus={() => trigger}
				className="overflow-hidden max-sm:h-[min(82dvh,var(--viewport-tedix-height))] max-sm:rounded-t-2xl"
			>
				<header className="shrink-0 border-b border-kumo-line px-4 py-4 pe-16">
					<SheetTitle>Comments</SheetTitle>
					<SheetDescription className="mt-1 line-clamp-2">
						<Link href={`/work/items/${itemId}`}>
							{detail.data?.workItem.title ?? headline}
						</Link>
					</SheetDescription>
				</header>
				<div
					ref={list}
					onScroll={({ currentTarget: el }) => {
						followLatest.current =
							el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
					}}
					className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4"
					aria-label="Work discussion"
					role="region"
				>
					{start !== null && start > 0 && (
						<Button
							size="sm"
							variant="ghost"
							onClick={() => setStart(Math.max(0, (start ?? 0) - 10))}
						>
							Earlier comments
						</Button>
					)}
					{detail.isSuccess && replies.length === 0 && (
						<Text tone="secondary">No comments yet.</Text>
					)}
					{detail.isPending && (
						<div role="status" aria-label="Loading comments">
							<ListSkeleton rows={3} rowClassName="h-12" />
						</div>
					)}
					{detail.isError && !detail.data && (
						<div className="space-y-2">
							<LoadError
								title="Comments couldn't be loaded"
								error={detail.error}
								onRetry={() => detail.refetch()}
								retrying={detail.isFetching}
							/>
							<Link href={`/work/items/${itemId}`}>Open task</Link>
						</div>
					)}
					{replies
						.slice(start ?? Math.max(0, replies.length - 5))
						.map((reply) => {
							const actor = workActorReference(
								reply.authorType,
								reply.authorId,
								reply.metadata,
							);
							const author = resolveWorkContributor(
								actor,
								reply.authorType === "user" ? "Team member" : "Agent",
								directory,
							);
							return (
								<div key={reply.id} className="flex items-start gap-2">
									<WorkActorAvatar actor={actor} name={author.label} />
									<div className="min-w-0">
										<div className="flex flex-wrap items-baseline gap-x-2">
											<Text weight="semibold">{author.label}</Text>
											<time
												dateTime={reply.createdAt}
												title={absoluteTime(reply.createdAt)}
												className="text-kumo-subtle type-tedix-caption"
											>
												{relativeTime(reply.createdAt)}
											</time>
										</div>
										<Text as="p" className="whitespace-pre-wrap break-words">
											{reply.body}
										</Text>
										<TaskFileList
											itemId={itemId}
											files={commentTaskFiles(reply.metadata)}
										/>
									</div>
								</div>
							);
						})}
				</div>
				<footer className="shrink-0 border-t border-kumo-line p-3 pb-[max(.75rem,env(safe-area-inset-bottom))]">
					<WorkItemCommentComposer itemId={itemId} reply />
				</footer>
			</SheetContent>
		</Sheet>
	);
}
