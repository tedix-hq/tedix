import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "@phosphor-icons/react";
import {
	TextPassageSchema,
	type OsOutputComment,
	type OsOutputCommentThread,
	type TextPassage,
} from "@tedix/api-contract/schemas/os-output-comments";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
	CommentComposer,
	type PostedComment,
} from "@/components/comment-composer";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import type { DocCommentsState } from "@/gadgets/doc-comments";
import { osApi } from "@/lib/api";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { subscribeOutputLive } from "@/lib/output-live-channel";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { workActorReference } from "@/lib/work-actor";

/** What the file's editor may ask for; it never sees or writes a comment. */
const editorCall = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("ready") }),
	z.strictObject({ action: z.literal("toggle") }),
	z.strictObject({ action: z.literal("focus"), threadId: z.uuid() }),
	z.strictObject({ action: z.literal("new"), passage: TextPassageSchema }),
	z.strictObject({
		action: z.literal("placed"),
		order: z.array(z.uuid()).max(500),
	}),
]);

const NO_THREADS: OsOutputCommentThread[] = [];

/**
 * The comments on the open file: reads and writes them, tells the editor
 * which passages to mark, and holds what the panel beside it shows.
 */
export function useOutputComments({
	workspaceId,
	outputId,
	linkedCommentId,
}: {
	workspaceId: string;
	/** Undefined while this view shows no file that can have comments. */
	outputId: string | undefined;
	/** A comment the page was opened for, such as from a notice. */
	linkedCommentId?: string;
}) {
	const client = useQueryClient();
	// Counts the editor's starts: a restarted editor is told everything again.
	const [ready, setReady] = useState(0);
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState<string | null>(null);
	const [writing, setWriting] = useState<TextPassage | null>(null);
	const [order, setOrder] = useState<string[] | null>(null);
	const [reveal, setReveal] = useState(0);
	const [resolved, setResolved] = useState(false);
	useEffect(() => {
		setReady(0);
		setOpen(false);
		setActive(null);
		setWriting(null);
		setOrder(null);
	}, [outputId]);
	const options = osQuery.osWorkspaces.outputs.listComments.queryOptions({
		input: { outputId: outputId ?? "" },
	});
	const list = useQuery({
		...options,
		enabled: outputId !== undefined && ready > 0,
	});
	const { queryKey } = options;
	const key = JSON.stringify(queryKey);
	useEffect(() => {
		if (!outputId || !ready) return;
		return subscribeOutputLive(workspaceId, (notice) => {
			// What changed while the connection was down was never announced.
			if (
				(notice.t === "comments" && notice.outputId === outputId) ||
				(notice.t === "live.connection" && notice.connected)
			)
				void client.invalidateQueries({ queryKey });
		});
		// The key is compared by value; it is a new array on every render.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [client, key, outputId, ready, workspaceId]);

	const threads = list.data?.threads ?? NO_THREADS;
	const canComment = list.data?.canComment === true;
	const focus = (threadId: string) => {
		setWriting(null);
		setActive(threadId);
		setOpen(true);
		setReveal((count) => count + 1);
		const thread = threads.find(({ id }) => id === threadId);
		if (thread) setResolved(thread.resolvedAt !== null);
	};
	const linked = linkedCommentId
		? threads.find(({ comments }) =>
				comments.some(({ id }) => id === linkedCommentId),
			)?.id
		: undefined;
	useEffect(() => {
		if (linked) focus(linked);
		// Only when the link changes, not each time the comments are read.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [linked, linkedCommentId]);

	const activeThread = threads.find(({ id }) => id === active);
	// Once resolved, a thread leaves the open list, and its mark the text.
	const listed =
		activeThread && (activeThread.resolvedAt !== null) === resolved;
	const newest = activeThread?.comments.at(-1);
	const { mutate: markRead } = useMutation({
		...osQuery.workspaceUnread.markWorkMentionRead.mutationOptions(),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workspaceUnread.key() }),
	});
	const seen = open && newest && !newest.own ? newest.id : undefined;
	useEffect(() => {
		if (seen) markRead({ commentId: seen });
	}, [seen, markRead]);

	const message = useMemo<DocCommentsState | undefined>(
		() =>
			ready && list.data
				? {
						canComment,
						threads: threads.map(({ id, anchor, resolvedAt }) => ({
							id,
							passage: anchor.passage,
							resolved: resolvedAt !== null,
						})),
						active: open && listed ? active : null,
						reveal,
						writing: open && writing !== null,
						open,
					}
				: undefined,
		[
			ready,
			list.data,
			canComment,
			threads,
			active,
			listed,
			reveal,
			writing,
			open,
		],
	);

	const onCall = (args: unknown): AppRuntimeHostResult => {
		const parsed = editorCall.safeParse(args);
		if (!outputId) return { ok: false, error: "not_permitted" };
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		const call = parsed.data;
		if (call.action === "ready") setReady((count) => count + 1);
		else if (call.action === "placed") setOrder(call.order);
		else if (call.action === "focus") focus(call.threadId);
		else if (call.action === "toggle") {
			setOpen(!open);
			setWriting(null);
		} else {
			if (!canComment) return { ok: false, error: "not_permitted" };
			setActive(null);
			setWriting(call.passage);
			setOpen(true);
			setReveal((count) => count + 1);
		}
		return { ok: true, value: null };
	};

	const refresh = () => client.invalidateQueries({ queryKey });
	return {
		/** Passed to the editor whenever it changes. */
		message,
		onCall,
		panel:
			outputId && open && list.data
				? {
						outputId,
						threads,
						canComment,
						order,
						active,
						writing,
						resolved,
						setResolved,
						focus,
						refresh,
						close: () => {
							setOpen(false);
							setWriting(null);
						},
						cancelWriting: () => setWriting(null),
						posted: async (threadId: string) => {
							await refresh();
							setWriting(null);
							setActive(threadId);
							setResolved(false);
						},
					}
				: null,
	};
}

type PanelProps = NonNullable<ReturnType<typeof useOutputComments>["panel"]>;

/** Beside the file on a wide screen; over its lower part on a phone. */
export function OutputCommentsPanel(props: PanelProps) {
	const { threads, order, resolved, writing } = props;
	const people = useChatMentionPeople(true);
	const place = new Map(order?.map((id, index) => [id, index]));
	const present = (thread: OsOutputCommentThread) =>
		order ? place.has(thread.id) : thread.present;
	const shown = threads
		.filter(({ resolvedAt }) => (resolvedAt !== null) === resolved)
		.sort(
			(a, b) =>
				Number(present(b)) - Number(present(a)) ||
				(place.get(a.id) ?? 0) - (place.get(b.id) ?? 0) ||
				a.anchor.passage.start - b.anchor.passage.start,
		);
	const resolvedCount = threads.filter((row) => row.resolvedAt).length;
	const add = async (
		{ text, pickedMentions }: PostedComment,
		about: { threadId: string } | { passage: TextPassage },
	) => {
		const { threadId, cannotOpen } =
			await osApi.osWorkspaces.outputs.addComment({
				outputId: props.outputId,
				...about,
				body: text,
				...(pickedMentions.length ? { pickedMentions } : {}),
			});
		if (cannotOpen?.length) {
			const names = cannotOpen.map(
				(id) => people.find((person) => person.id === id)?.name ?? "Someone",
			);
			toast.warning(
				`${names.join(", ")} cannot open this workspace and was not notified. Share the workspace first.`,
			);
		}
		await props.posted(threadId);
	};
	return (
		<aside
			aria-label="Comments"
			className="absolute inset-x-0 bottom-0 z-10 flex max-h-[62%] min-h-48 flex-col rounded-t-xl border-kumo-line border-t bg-kumo-base shadow-lg @min-[860px]:static @min-[860px]:max-h-none @min-[860px]:w-80 @min-[860px]:shrink-0 @min-[860px]:rounded-none @min-[860px]:border-t-0 @min-[860px]:border-l @min-[860px]:shadow-none"
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) props.close();
			}}
		>
			<header className="flex shrink-0 items-center justify-between gap-2 border-kumo-hairline border-b px-3 py-2">
				<Text as="h2" role="label" weight="semibold">
					Comments
				</Text>
				<div className="flex items-center gap-2">
					{resolvedCount || resolved ? (
						<SegmentedControl
							ariaLabel="Which comments"
							compact
							value={resolved ? "resolved" : "open"}
							onValueChange={(value) => props.setResolved(value === "resolved")}
							options={[
								{ value: "open", label: "Open" },
								{ value: "resolved", label: `Resolved (${resolvedCount})` },
							]}
						/>
					) : null}
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Close comments"
						onClick={props.close}
					>
						<X aria-hidden size={16} />
					</Button>
				</div>
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
				{writing ? (
					<div className="grid gap-2 border-kumo-hairline border-b p-3">
						<Quote text={writing.text} />
						<CommentComposer
							key={`${writing.start}:${writing.text}`}
							draftKey={`tedix.file-comment.draft.${props.outputId}`}
							label="Your comment"
							placeholder="Comment, or type @ to name someone"
							submitLabel="Comment"
							autoFocus
							refocus={false}
							onCancel={props.cancelWriting}
							post={(comment) => add(comment, { passage: writing })}
						/>
					</div>
				) : null}
				{shown.length ? (
					<ul className="m-0 list-none p-0">
						{shown.map((thread) => (
							<Thread
								key={thread.id}
								thread={thread}
								present={present(thread)}
								active={thread.id === props.active}
								panel={props}
								reply={(comment) => add(comment, { threadId: thread.id })}
							/>
						))}
					</ul>
				) : writing ? null : (
					<Text as="p" tone="secondary" className="m-0 p-4">
						{resolved
							? "No resolved comments."
							: props.canComment
								? "No open comments. Select text in the document, then choose Comment."
								: "No open comments."}
					</Text>
				)}
			</div>
		</aside>
	);
}

function Quote({ text, all = false }: { text: string; all?: boolean }) {
	return (
		<span
			className={cn(
				"block border-kumo-line border-s-2 ps-2 text-kumo-subtle wrap-anywhere whitespace-pre-line type-tedix-label",
				all ? "max-h-40 overflow-y-auto" : "line-clamp-2",
			)}
		>
			{sanitizeUntrustedText(text.replaceAll("\uFFFC", " "))}
		</span>
	);
}

function Thread({
	thread,
	present,
	active,
	panel,
	reply,
}: {
	thread: OsOutputCommentThread;
	present: boolean;
	active: boolean;
	panel: PanelProps;
	reply: (comment: PostedComment) => Promise<unknown>;
}) {
	const row = useRef<HTMLLIElement>(null);
	useEffect(() => {
		if (active) row.current?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const settle = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.resolveComment({
				outputId: panel.outputId,
				threadId: thread.id,
				resolved: thread.resolvedAt === null,
			}),
		onSuccess: panel.refresh,
		onError: (error) => toast.error(errorMessage(error)),
	});
	const onlyMine = thread.comments.every(({ own }) => own);
	const resolver =
		thread.resolvedById &&
		thread.comments.find(({ authorId }) => authorId === thread.resolvedById)
			?.authorName;
	return (
		<li
			ref={row}
			aria-current={active || undefined}
			className={cn(
				"grid gap-2 border-kumo-hairline border-b p-3",
				active && "bg-kumo-tint",
			)}
		>
			<Button
				variant="ghost"
				multiline
				className="grid min-h-9 w-full justify-items-start gap-1 px-1 text-start font-normal"
				onClick={() => panel.focus(thread.id)}
			>
				{present ? null : (
					<Text as="span" role="caption" tone="secondary">
						This text was deleted from the document
					</Text>
				)}
				<Quote text={thread.anchor.passage.text} all={active && !present} />
			</Button>
			{thread.comments.map((comment, index) => (
				<Comment
					key={comment.id}
					comment={comment}
					outputId={panel.outputId}
					canDelete={
						panel.canComment && !!comment.own && (index > 0 || onlyMine)
					}
					refresh={panel.refresh}
				/>
			))}
			{thread.resolvedAt ? (
				<Text as="p" role="caption" tone="secondary" className="m-0">
					Resolved{resolver ? ` by ${sanitizeUntrustedText(resolver)}` : ""}{" "}
					{relativeTime(thread.resolvedAt)}
				</Text>
			) : null}
			{panel.canComment ? (
				<>
					{active && !thread.resolvedAt ? (
						<CommentComposer
							draftKey={`tedix.file-comment.draft.${thread.id}`}
							label="Answer"
							placeholder="Answer…"
							submitLabel="Answer"
							reply
							post={reply}
						/>
					) : null}
					<div className="flex gap-1">
						{active || thread.resolvedAt ? null : (
							<Button
								size="sm"
								variant="ghost"
								onClick={() => panel.focus(thread.id)}
							>
								Answer
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							loading={settle.isPending}
							onClick={() => settle.mutate()}
						>
							{thread.resolvedAt ? "Reopen" : "Resolve"}
						</Button>
					</div>
				</>
			) : null}
		</li>
	);
}

function Comment({
	comment,
	outputId,
	canDelete,
	refresh,
}: {
	comment: OsOutputComment;
	outputId: string;
	canDelete: boolean;
	refresh: () => Promise<unknown>;
}) {
	const [confirming, setConfirming] = useState(false);
	const remove = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.outputs.deleteComment({
				outputId,
				commentId: comment.id,
			}),
		onSuccess: refresh,
		onError: (error) => toast.error(errorMessage(error)),
	});
	const name = sanitizeUntrustedText(comment.authorName);
	return (
		<div className="flex min-w-0 items-start gap-2">
			<WorkActorAvatar
				actor={workActorReference(comment.authorType, comment.authorId)}
				name={name}
			/>
			<div className="grid min-w-0 flex-1 gap-0.5">
				<Text as="p" role="label" tone="secondary" className="m-0">
					<Text as="span" role="label" weight="medium">
						{name}
					</Text>
					{comment.throughAgent ? ", through the workspace agent" : ""} ·{" "}
					<time
						dateTime={comment.createdAt}
						title={absoluteTime(comment.createdAt)}
					>
						{relativeTime(comment.createdAt)}
					</time>
				</Text>
				<Text as="p" className="m-0 whitespace-pre-wrap wrap-anywhere">
					{sanitizeUntrustedText(comment.body)}
				</Text>
				{canDelete ? (
					<div className="-ms-1.5 flex gap-1">
						{confirming ? (
							<>
								<Button
									size="xs"
									variant="destructive"
									loading={remove.isPending}
									onClick={() => remove.mutate()}
								>
									Delete comment
								</Button>
								<Button
									size="xs"
									variant="ghost"
									disabled={remove.isPending}
									onClick={() => setConfirming(false)}
								>
									Keep
								</Button>
							</>
						) : (
							<Button
								size="xs"
								variant="ghost"
								onClick={() => setConfirming(true)}
							>
								Delete
							</Button>
						)}
					</div>
				) : null}
			</div>
		</div>
	);
}
