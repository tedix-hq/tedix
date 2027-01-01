import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "@phosphor-icons/react";
import {
	AddOsOutputCommentInputSchema,
	TextPassageSchema,
	type OsOutputComment,
	type OsOutputCommentThread,
} from "@tedix/api-contract/schemas/os-output-comments";
import {
	commentPlaceLabel,
	commentQuote,
} from "@tedix/api-contract/utils/comment-place";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
	CommentComposer,
	type PostedComment,
} from "@/components/comment-composer";
import { ClientShareAnswer } from "@/components/client-share-answer";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import type { EditorCommentsState } from "@/gadgets/editor-comments";
import { osApi } from "@/lib/api";
import type { AppRuntimeHostResult } from "@/lib/app-runtime-protocol";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { subscribeOutputLive } from "@/lib/output-live-channel";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { workActorReference } from "@/lib/work-actor";

const newCommentAbout = AddOsOutputCommentInputSchema.shape;
/** What the file's editor may ask for; it never sees or writes a comment. */
const editorCall = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("ready") }),
	z.strictObject({ action: z.literal("toggle") }),
	z.strictObject({ action: z.literal("focus"), threadId: z.uuid() }),
	z.strictObject({
		action: z.literal("new"),
		passage: TextPassageSchema.optional(),
		cells: newCommentAbout.cells,
		slide: newCommentAbout.slide,
		label: z.string().max(200).optional(),
		text: z.string().max(500).optional(),
	}),
	z.strictObject({ action: z.literal("stale") }),
	z.strictObject({
		action: z.literal("placed"),
		places: z
			.array(
				z.strictObject({
					id: z.uuid(),
					label: z.string().max(200).optional(),
					text: z.string().max(500).optional(),
				}),
			)
			.max(500),
	}),
]);

/** Where a comment is in the file as the editor has it, and what it says. */
type CommentPlace = Extract<
	z.infer<typeof editorCall>,
	{ action: "placed" }
>["places"][number];
/** What the comment being written is about, and how that reads. */
type Writing = Omit<
	Extract<z.infer<typeof editorCall>, { action: "new" }>,
	"action"
>;

type CommentedKind = "document" | "sheet" | "presentation";
const NO_THREADS: OsOutputCommentThread[] = [];

/**
 * The comments on the open file: reads and writes them, tells the editor
 * which passages to mark, and holds what the panel beside it shows.
 */
export function useOutputComments({
	workspaceId,
	outputId,
	currentRevisionId,
	kind,
	linkedCommentId,
	alone = false,
}: {
	workspaceId: string;
	/** Undefined while this view shows no file that can have comments. */
	outputId: string | undefined;
	currentRevisionId?: string;
	kind: CommentedKind;
	/** A comment the page was opened for, such as from a notice. */
	linkedCommentId?: string;
	/** No live connection to the workspace: comments are read again regularly. */
	alone?: boolean;
}) {
	const client = useQueryClient();
	// Counts the editor's starts: a restarted editor is told everything again.
	const [ready, setReady] = useState(0);
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState<string | null>(null);
	const [writing, setWriting] = useState<Writing | null>(null);
	const [places, setPlaces] = useState<{ id: string; label?: string }[] | null>(
		null,
	);
	// What a deleted passage, cell or slide last said, before the file was saved.
	const [lastPlaces, setLastPlaces] = useState(new Map<string, CommentPlace>());
	const [start, setStart] = useState(0);
	const [reveal, setReveal] = useState(0);
	const [resolved, setResolved] = useState(false);
	useEffect(() => {
		setReady(0);
		setOpen(false);
		setActive(null);
		setWriting(null);
		setPlaces(null);
		setLastPlaces(new Map());
	}, [outputId]);
	const options = osQuery.osWorkspaces.outputs.listComments.queryOptions({
		input: { outputId: outputId ?? "" },
	});
	const list = useQuery({
		...options,
		enabled: outputId !== undefined && ready > 0,
		refetchInterval: alone ? 10_000 : false,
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
	const clientAnswers =
		alone || list.isError ? undefined : list.data?.clientAnswers;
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
	const resolvedAt = open && listed ? activeThread.resolvedAt : undefined;
	const viewedThread = open && listed && (resolvedAt || active === linked);
	const seen = viewedThread
		? activeThread?.id
		: open && newest && !newest.own
			? newest.id
			: undefined;
	useEffect(() => {
		if (seen) markRead({ commentId: seen });
	}, [seen, resolvedAt, markRead]);

	// A notice of suggested changes names no comment; the file itself shows them.
	const suggested = list.data?.suggestionNotices?.join(" ");
	useEffect(() => {
		for (const commentId of suggested?.split(" ") ?? [])
			markRead({ commentId });
	}, [suggested, markRead]);

	const message = useMemo<EditorCommentsState | undefined>(
		() =>
			ready && list.data
				? {
						canComment,
						you: list.data.you,
						threads: threads.map(
							({ id, anchor, present, revision, resolvedAt }) => {
								const { kind: _kind, ...about } = anchor;
								return {
									id,
									present,
									revision,
									resolved: resolvedAt !== null,
									...about,
								};
							},
						),
						active: open && listed ? active : null,
						reveal,
						writing: open && writing !== null,
						open,
						start,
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
			start,
		],
	);

	const refresh = () => client.invalidateQueries({ queryKey });
	const onCall = (args: unknown): AppRuntimeHostResult => {
		const parsed = editorCall.safeParse(args);
		if (!outputId) return { ok: false, error: "not_permitted" };
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		const call = parsed.data;
		if (call.action === "ready") setReady((count) => count + 1);
		else if (call.action === "placed") {
			setPlaces(call.places);
			setLastPlaces(
				(last) =>
					new Map([
						...last,
						...call.places.map((place) => [place.id, place] as const),
					]),
			);
		} else if (call.action === "stale") void refresh();
		else if (call.action === "focus") focus(call.threadId);
		else if (call.action === "toggle") {
			setOpen(!open);
			setWriting(null);
		} else {
			const { action: _action, ...about } = call;
			if (!canComment) return { ok: false, error: "not_permitted" };
			setActive(null);
			setWriting(about);
			setOpen(true);
			setReveal((count) => count + 1);
		}
		return { ok: true, value: null };
	};

	return {
		/** Passed to the editor whenever it changes. */
		message,
		onCall,
		clientAnswerCount: clientAnswers?.length ?? 0,
		openPanel: () => setOpen(true),
		panel:
			outputId && open && list.data
				? {
						outputId,
						threads,
						clientAnswers,
						currentRevisionId,
						canComment,
						kind,
						places,
						lastPlaces,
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
						begin: () => setStart((count) => count + 1),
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
type PostResult = Awaited<
	ReturnType<typeof osApi.osWorkspaces.outputs.addComment>
>;
type TediMentionWarnings = NonNullable<PostResult["tedisCannotOpen"]>;
type TedisAsked = NonNullable<PostResult["tedisAsked"]>;

/** Beside the file on a wide screen, below it on a phone. */
export function OutputCommentsPanel(props: PanelProps) {
	const { threads, kind, places, resolved, writing, outputId } = props;
	const client = useQueryClient();
	const [mentionWarnings, setMentionWarnings] = useState<
		Record<string, TediMentionWarnings>
	>({});
	const [tedisAsked, setTedisAsked] = useState<Record<string, TedisAsked>>({});
	const people = useChatMentionPeople(props.canComment);
	const accessOptions = osQuery.osWorkspaces.outputs.listComments.queryOptions({
		input: { outputId, mentionUserIds: people.map(({ id }) => id).sort() },
	});
	const access = useQuery({
		...accessOptions,
		enabled: props.canComment && people.length > 0,
	});
	const withAccess = new Set(access.data?.mentionUserIdsWithAccess);
	const mentionPeople = people.map((person) => ({
		...person,
		preferred: withAccess.has(person.id),
	}));
	const shareOptions = osQuery.osShares.shares.list.queryOptions({
		input: { resourceType: "output", resourceId: outputId },
	});
	const place = new Map(
		places?.map((row, index) => [row.id, { ...row, index }]),
	);
	const present = (thread: OsOutputCommentThread) =>
		places ? place.has(thread.id) : thread.present;
	const shown = threads
		.filter(({ resolvedAt }) => (resolvedAt !== null) === resolved)
		.sort(
			(a, b) =>
				Number(present(b)) - Number(present(a)) ||
				(place.get(a.id)?.index ?? 0) - (place.get(b.id)?.index ?? 0),
		);
	const resolvedCount = threads.filter((row) => row.resolvedAt).length;
	const add = async (
		{ text, pickedMentions }: PostedComment,
		about: { threadId: string } | Pick<Writing, "passage" | "cells" | "slide">,
	) => {
		const {
			threadId,
			commentId,
			cannotOpen,
			canShareFile,
			tedisAsked: asked,
			tedisCannotOpen,
		} = await osApi.osWorkspaces.outputs.addComment({
			outputId: props.outputId,
			...about,
			body: text,
			...(pickedMentions.length ? { pickedMentions } : {}),
		});
		if (asked) setTedisAsked((current) => ({ ...current, [commentId]: asked }));
		if (tedisCannotOpen?.length)
			setMentionWarnings((current) => ({
				...current,
				[commentId]: tedisCannotOpen,
			}));
		for (const id of cannotOpen ?? []) {
			const person = people.find((candidate) => candidate.id === id);
			const pick = pickedMentions.find(({ userId }) => userId === id);
			const name = sanitizeUntrustedText(
				person?.name ??
					(pick ? text.slice(pick.start + 1, pick.end) : "Someone"),
			);
			const message = `${name} cannot open this file and was not notified.`;
			const email = person?.email;
			if (!canShareFile || !email) {
				toast.warning(message, {
					description: "Ask the person who shared the file to invite them.",
				});
				continue;
			}
			const toastId = toast.warning(message, {
				actions: [
					{
						children: "Share file (can comment)",
						onClick: async () => {
							toast.dismiss(toastId);
							try {
								const result = await osApi.osShares.shares.people.add({
									resourceType: "output",
									resourceId: outputId,
									person: email,
									fileRole: "comment",
								});
								if (result.status !== "added") {
									toast.error(
										`Use the file’s Share dialog to confirm who to invite.`,
									);
									return;
								}
								toast.success(`${name} can now comment on this file.`);
								void client.invalidateQueries({
									queryKey: shareOptions.queryKey,
								});
								void client.invalidateQueries({
									queryKey: accessOptions.queryKey,
								});
							} catch (error) {
								toast.error(
									errorMessage(error, "The file couldn't be shared."),
								);
							}
						},
					},
				],
			});
		}
		await props.posted(threadId);
	};
	return (
		<aside
			aria-label="Comments"
			className="flex max-h-[55%] min-h-48 shrink-0 [[data-touch-keyboard]_&]:max-h-[85%] flex-col border-kumo-line border-t bg-kumo-base @min-[860px]:max-h-none @min-[860px]:w-80 @min-[860px]:border-t-0 @min-[860px]:border-l"
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) props.close();
			}}
		>
			<header className="flex shrink-0 items-center justify-between gap-2 border-kumo-hairline border-b px-3 py-2">
				<Text as="h2" role="label" weight="semibold">
					Comments
				</Text>
				<div className="flex items-center gap-2">
					{props.canComment && kind !== "document" ? (
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Comment on the ${COMMENTED[kind].chosen}`}
							title={`Comment on the ${COMMENTED[kind].chosen}`}
							onClick={props.begin}
						>
							<Plus aria-hidden size={16} />
						</Button>
					) : null}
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
				{props.clientAnswers?.length ? (
					<section className="grid gap-2 border-kumo-hairline border-b p-3">
						<Text as="h3" role="label" weight="semibold">
							Client answers
						</Text>
						<ul className="m-0 grid list-none gap-2 p-0">
							{props.clientAnswers.toReversed().map((answer) => (
								<li
									key={`${answer.shareLinkId}:${answer.email}:${answer.revisionId}`}
									className="grid min-w-0"
								>
									<ClientShareAnswer
										answer={answer}
										current={answer.revisionId === props.currentRevisionId}
									/>
								</li>
							))}
						</ul>
					</section>
				) : null}
				{writing ? (
					<div className="grid gap-2 border-kumo-hairline border-b p-3">
						<Place label={writing.label} />
						<Quote text={writing.passage?.text ?? writing.text ?? ""} />
						<CommentComposer
							key={JSON.stringify(writing)}
							draftKey={`tedix.file-comment.draft.${props.outputId}`}
							label="Your comment"
							placeholder="Comment, or type @ to name someone"
							submitLabel="Comment"
							mentionPeople={mentionPeople}
							autoFocus
							refocus={false}
							onCancel={props.cancelWriting}
							post={(comment) => {
								const { label: _label, text: _text, ...about } = writing;
								return add(comment, about);
							}}
						/>
					</div>
				) : null}
				{shown.length ? (
					<ul className="m-0 list-none p-0">
						{shown.map((thread) => (
							<Thread
								key={thread.id}
								thread={thread}
								label={
									place.get(thread.id)?.label ??
									commentPlaceLabel(thread.anchor)
								}
								text={
									props.lastPlaces.get(thread.id)?.text ??
									commentQuote(thread.anchor)
								}
								present={present(thread)}
								active={thread.id === props.active}
								panel={props}
								mentionWarnings={mentionWarnings}
								tedisAsked={tedisAsked}
								mentionPeople={mentionPeople}
								reply={(comment) => add(comment, { threadId: thread.id })}
							/>
						))}
					</ul>
				) : writing ? null : (
					<Text as="p" tone="secondary" className="m-0 p-4">
						{resolved
							? "No resolved comments."
							: props.canComment
								? `No open comments. ${COMMENTED[kind].how}`
								: "No open comments."}
					</Text>
				)}
			</div>
		</aside>
	);
}

const COMMENTED: Record<
	CommentedKind,
	{ chosen: string; how: string; gone: string }
> = {
	document: {
		chosen: "selected text",
		how: "Select text in the document, then choose Comment.",
		gone: "This text was deleted from the document",
	},
	sheet: {
		chosen: "selected cells",
		how: "Select cells, then choose + here or Comment in the right-click menu.",
		gone: "No longer in the sheet",
	},
	presentation: {
		chosen: "selected element or this slide",
		how: "Open a slide or select something on it, then choose +.",
		gone: "No longer in the presentation",
	},
};

function Place({ label }: { label: string | undefined }) {
	return label ? (
		<Text as="span" role="caption" tone="secondary">
			{sanitizeUntrustedText(label)}
		</Text>
	) : null;
}

function Quote({ text, all = false }: { text: string; all?: boolean }) {
	if (!text.trim()) return null;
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
	label,
	text,
	present,
	active,
	panel,
	mentionWarnings,
	tedisAsked,
	mentionPeople,
	reply,
}: {
	thread: OsOutputCommentThread;
	label: string | undefined;
	text: string;
	present: boolean;
	active: boolean;
	panel: PanelProps;
	mentionWarnings: Record<string, TediMentionWarnings>;
	tedisAsked: Record<string, TedisAsked>;
	mentionPeople: NonNullable<
		React.ComponentProps<typeof CommentComposer>["mentionPeople"]
	>;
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
						{COMMENTED[panel.kind].gone}
					</Text>
				)}
				<Place label={label} />
				<Quote text={text} all={active && !present} />
			</Button>
			{thread.comments.map((comment, index) => (
				<Comment
					key={comment.id}
					comment={comment}
					outputId={panel.outputId}
					mentionWarnings={mentionWarnings[comment.id]}
					waitingFor={tedisAsked[comment.id]?.filter(
						({ tediId }) =>
							!thread.comments
								.slice(index + 1)
								.some(({ authorId }) => authorId === tediId),
					)}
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
							mentionPeople={mentionPeople}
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

function TediMentionWarning({
	warning,
}: {
	warning: TediMentionWarnings[number];
}) {
	const { tediId, addToWorkspaceId, reason } = warning;
	const name = sanitizeUntrustedText(warning.name);
	const client = useQueryClient();
	const add = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osCollaborators.add({ workspaceId, tediId, role: "build" }),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQueryKeys.collaborators() }),
	});
	return (
		<div className="grid justify-items-start gap-1">
			<Text
				as="p"
				role="caption"
				tone="secondary"
				className="m-0"
				aria-live="polite"
			>
				{add.isSuccess
					? `${name} was added to the workspace. Mention it again to ask for an answer.`
					: `${name} cannot open this file and did not run.`}
				{!addToWorkspaceId && reason === "workspace"
					? " Ask someone who can share the workspace to add it."
					: ""}
			</Text>
			{addToWorkspaceId && !add.isSuccess ? (
				<Button
					size="xs"
					variant="secondary"
					loading={add.isPending}
					onClick={() => add.mutate(addToWorkspaceId)}
				>
					Add {name} to workspace (Can build)
				</Button>
			) : null}
			{add.isError ? (
				<Text
					as="p"
					role="caption"
					tone="secondary"
					className="m-0"
					aria-live="polite"
				>
					{errorMessage(add.error, "Couldn't add the tedi to the workspace.")}
				</Text>
			) : null}
		</div>
	);
}

function Comment({
	comment,
	outputId,
	mentionWarnings,
	waitingFor,
	canDelete,
	refresh,
}: {
	comment: OsOutputComment;
	outputId: string;
	mentionWarnings?: TediMentionWarnings;
	/** Tedis this comment asked that have not answered yet. */
	waitingFor?: TedisAsked;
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
			{comment.authorType !== "imported_word" &&
				comment.authorType !== "imported_excel" && (
					<WorkActorAvatar
						actor={workActorReference(comment.authorType, comment.authorId)}
						name={name}
					/>
				)}
			<div className="grid min-w-0 flex-1 gap-0.5">
				<Text as="p" role="label" tone="secondary" className="m-0">
					<Text as="span" role="label" weight="medium">
						{name}
					</Text>
					{comment.authorType === "imported_word"
						? " (imported from Word)"
						: comment.authorType === "imported_excel"
							? " (imported from Excel)"
							: ""}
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
				{waitingFor?.map(({ tediId, name }) => (
					<Text
						as="p"
						key={tediId}
						role="caption"
						tone="secondary"
						className="m-0"
						aria-live="polite"
					>
						{sanitizeUntrustedText(name)} was asked. Its answer will appear
						here.
					</Text>
				))}
				{mentionWarnings?.map((warning) => (
					<TediMentionWarning key={warning.tediId} warning={warning} />
				))}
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
