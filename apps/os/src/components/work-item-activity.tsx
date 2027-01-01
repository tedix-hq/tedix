import {
	useMutation,
	useQueryClient,
	type UseQueryResult,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { osQuery } from "@/lib/os-query-options";
import { commentTaskFiles } from "@tedix/api-contract/schemas/task-files";
import type { WorkItemCommentPageSchema } from "@tedix/api-contract/schemas/work-item-comments";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import { workExecutorLabel } from "@tedix/api-contract/utils/work-executor-label";
import type * as z from "zod";
import { LoadError } from "@/components/kumo/alert";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import type { WorkFactoryCursor } from "@/lib/query-options/work";
import { absoluteTime } from "@/lib/time";
import { workActorReference } from "@/lib/work-actor";
import { lookingAtTab } from "@/lib/workspace-unread";
import { OS_COPY } from "@/shared/os-copy";
import { DetailUnavailable } from "./detail-unavailable";
import { ImportedTaskComment } from "./imported-task-comment";
import { TaskFileList } from "./task-files";
import { WorkActorAvatar } from "./work-actor-avatar";
import { commentEditedAt, WorkItemCommentBody } from "./work-item-comment-body";
import { WorkItemCommentComposer } from "./work-item-comment-composer";
import { WorkItemDescription } from "./work-item-description";
import { WorkHistory } from "./work-item-history";
import { WorkItemQuestions } from "./work-item-questions";
import type { PrincipalNames } from "./work-item-status";
import { PageControls, type useCursorPaging } from "./work-operations-shared";

/** The dispatcher's own note, without its executor key and exact time. */
function plainDispatchNote(body: string): string {
	const executor = /^Dispatched to (\S+) at \S+$/.exec(body)?.[1];
	if (!executor) return body;
	if (executor === "human") return "Given to a person.";
	if (executor === "any-local") return "Sent to a connected computer.";
	const app = WorkExecutorSchema.safeParse(executor);
	// A tedi chosen by name is recorded by its id.
	return app.success && app.data !== "tedi"
		? `Sent to ${workExecutorLabel(app.data)}.`
		: "Given to a tedi.";
}

type WorkCommentPage = z.infer<typeof WorkItemCommentPageSchema>;

export function WorkItemActivity({
	item,
	principalNames,
	firstCommentPage,
	olderComments,
	commentPaging,
	focusCommentId,
	onClearCommentFocus,
	events,
	eventPaging,
	canUndoFiling,
}: {
	item: WorkItem;
	principalNames: PrincipalNames;
	firstCommentPage: WorkCommentPage;
	olderComments: UseQueryResult<WorkCommentPage>;
	focusCommentId?: string;
	onClearCommentFocus?: () => void;
	commentPaging: ReturnType<typeof useCursorPaging<WorkFactoryCursor>>;
	events: UseQueryResult<
		Awaited<ReturnType<typeof osApi.workItems.listEvents>>
	>;
	eventPaging: ReturnType<typeof useCursorPaging<number>>;
	canUndoFiling: boolean;
}) {
	const paged = Boolean(commentPaging.cursor || focusCommentId);
	const commentPage = paged ? olderComments.data : firstCommentPage;
	const target = commentPage?.comments.find(
		(comment) => comment.id === focusCommentId,
	)?.id;
	const targetRow = useRef<HTMLLIElement>(null);
	const client = useQueryClient();
	const { mutate: markCommentsRead } = useMutation({
		...osQuery.workspaceUnread.markTaskNewsRead.mutationOptions(),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workspaceUnread.key() }),
	});
	const comments = commentPage?.comments;
	const lastMarked = useRef<string | null>(null);
	useEffect(() => {
		if (!comments?.length) return;
		const commentIds = comments.flatMap(({ id, authorType }) =>
			authorType === "imported" ? [] : [id],
		);
		if (!commentIds.length) return;
		const key = JSON.stringify([item.id, commentIds]);
		const markSeen = () => {
			if (!lookingAtTab() || lastMarked.current === key) return;
			lastMarked.current = key;
			markCommentsRead(
				{ workItemId: item.id, commentIds },
				{
					onError: () => {
						if (lastMarked.current === key) lastMarked.current = null;
					},
				},
			);
		};
		markSeen();
		window.addEventListener("focus", markSeen);
		document.addEventListener("visibilitychange", markSeen);
		return () => {
			window.removeEventListener("focus", markSeen);
			document.removeEventListener("visibilitychange", markSeen);
		};
	}, [comments, item.id, markCommentsRead]);
	useEffect(() => {
		if (!target) return;
		const frame = requestAnimationFrame(() => {
			targetRow.current?.focus({ preventScroll: true });
			targetRow.current?.scrollIntoView({ block: "center" });
		});
		return () => cancelAnimationFrame(frame);
	}, [target]);
	return (
		<>
			<WorkItemQuestions
				key={item.id}
				itemId={item.id}
				canAsk={
					item.disposition === "accepted" || item.disposition === "proposed"
				}
				principalNames={principalNames}
			/>
			<PageSection aria-label={OS_COPY.work.activity}>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>{OS_COPY.work.activity}</SectionTitle>
						<SectionDescription>
							{OS_COPY.work.activityDescription}
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<WorkItemCommentComposer key={item.id} itemId={item.id} />
				{focusCommentId && onClearCommentFocus ? (
					<Button
						variant="outline"
						onClick={() => {
							commentPaging.reset();
							onClearCommentFocus();
						}}
					>
						Latest comments
					</Button>
				) : null}
				{paged && olderComments.isError ? (
					<DetailUnavailable
						resource={focusCommentId ? "Linked comment" : "Older comments"}
						error={olderComments.error}
					/>
				) : paged && olderComments.isPending ? (
					<Skeleton className="h-16" />
				) : commentPage?.comments.length ? (
					<Collection
						aria-label={OS_COPY.work.activity}
						className="[&>li]:px-4 [&>li]:py-3"
					>
						{commentPage.comments
							.slice()
							.reverse()
							.map((comment) => {
								if (comment.authorType === "imported")
									return (
										<li
											key={comment.id}
											ref={comment.id === target ? targetRow : undefined}
											tabIndex={comment.id === target ? -1 : undefined}
										>
											<ImportedTaskComment
												body={comment.body}
												author={
													typeof comment.metadata?.sourceAuthor === "string"
														? comment.metadata.sourceAuthor
														: undefined
												}
												date={
													typeof comment.metadata?.sourceDate === "string"
														? comment.metadata.sourceDate
														: undefined
												}
											/>
										</li>
									);
								const authorName =
									principalNames.get(
										`${comment.authorType}:${comment.authorId}`,
									) ??
									(comment.authorType === "system" ? "Tedix" : "Team member");
								return (
									<li
										ref={comment.id === target ? targetRow : undefined}
										tabIndex={comment.id === target ? -1 : undefined}
										className="flex min-w-0 items-start gap-3 focus:bg-kumo-tint"
										key={comment.id}
									>
										<WorkActorAvatar
											actor={workActorReference(
												comment.authorType,
												comment.authorId,
												comment.metadata,
											)}
											name={authorName}
										/>
										<div className="grid min-w-0 flex-1 gap-1">
											<Text role="label" tone="secondary">
												<Text as="span" role="label" weight="medium">
													{authorName}
												</Text>{" "}
												·{" "}
												<time
													dateTime={comment.createdAt}
													title={absoluteTime(comment.createdAt)}
												>
													{absoluteTime(comment.createdAt)}
												</time>
											</Text>
											<WorkItemCommentBody
												itemId={item.id}
												commentId={comment.id}
												body={comment.body}
												editedAt={commentEditedAt(comment.metadata)}
												own={
													commentPage.ownCommentIds?.includes(comment.id) ??
													false
												}
											>
												<WorkItemDescription
													item={item}
													comments={[]}
													content={plainDispatchNote(comment.body)}
													interactive={false}
												/>
												<TaskFileList
													itemId={item.id}
													files={commentTaskFiles(comment.metadata)}
												/>
											</WorkItemCommentBody>
										</div>
									</li>
								);
							})}
					</Collection>
				) : (
					<Text tone="secondary">{OS_COPY.work.emptyActivity}</Text>
				)}
				<PageControls
					label="comment"
					hasPrevious={commentPaging.hasPrevious}
					hasNext={Boolean(commentPage?.commentsNextCursor)}
					onPrevious={commentPaging.reset}
					onBack={commentPaging.previous}
					onNext={() => {
						if (commentPage?.commentsNextCursor)
							commentPaging.next(commentPage.commentsNextCursor);
					}}
				/>
			</PageSection>
			{events.isError ? (
				<LoadError
					title="History couldn't load"
					error={events.error}
					onRetry={() => events.refetch({ cancelRefetch: false })}
					retrying={events.isFetching}
				/>
			) : events.isPending ? (
				<Skeleton className="h-16" />
			) : (
				<WorkHistory
					events={events.data.events}
					// A later move may sit on a newer page, so only the newest page offers undo.
					filingUndoItem={
						canUndoFiling && !eventPaging.hasPrevious ? { ...item } : undefined
					}
					principalNames={principalNames}
				/>
			)}
			<PageControls
				label="history"
				hasPrevious={eventPaging.hasPrevious}
				hasNext={Boolean(events.data?.nextSequence)}
				onPrevious={eventPaging.reset}
				onBack={eventPaging.previous}
				onNext={() => {
					if (events.data?.nextSequence)
						eventPaging.next(events.data.nextSequence);
				}}
			/>
		</>
	);
}
