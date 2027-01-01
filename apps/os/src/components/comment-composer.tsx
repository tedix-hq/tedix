import { useMutation } from "@tanstack/react-query";
import { PaperPlaneTilt } from "@phosphor-icons/react";
import {
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type KeyboardEvent,
} from "react";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import { cn } from "@/components/kumo/cn";
import {
	WorkspaceChatCommandMenu,
	chatMentionMatches,
	insertChatMention,
	workspaceChatCommand,
} from "@/components/workspace-chat-command-menu";
import { TaskFilePicker } from "@/components/task-file-picker";
import type { PickedTaskFiles } from "@/lib/use-picked-task-files";
import { usePickableTedis } from "@/lib/use-tedi-names";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { getChatDraftItem, setChatDraftItem } from "@/lib/chat-draft-storage";
import { errorMessage } from "@/lib/orpc-error";
import type { WorkItemCommentMention } from "@tedix/api-contract/schemas/work-item-comments";

function moveMentions(
	mentions: WorkItemCommentMention[],
	previous: string,
	next: string,
) {
	if (!mentions.length || previous === next) return mentions;
	// Find the replaced range and keep only selections untouched by the edit.
	let start = 0;
	while (start < previous.length && previous[start] === next[start]) start++;
	let end = previous.length;
	let nextEnd = next.length;
	while (
		end > start &&
		nextEnd > start &&
		previous[end - 1] === next[nextEnd - 1]
	) {
		end--;
		nextEnd--;
	}
	const shift = nextEnd - end;
	return mentions.flatMap((mention) => {
		if (mention.start < end && mention.end > start) return [];
		const moved =
			mention.start >= end
				? { ...mention, start: mention.start + shift, end: mention.end + shift }
				: mention;
		return (moved.start === 0 || /\s/u.test(next[moved.start - 1]!)) &&
			!/^[\p{L}\p{M}\p{N}_-]/u.test(next.slice(moved.end))
			? [moved]
			: [];
	});
}

interface CommentDraft {
	body: string;
	mentions: WorkItemCommentMention[];
}

/** The comment left unsent here, so leaving the page keeps it. */
function readDraft(draftKey: string): CommentDraft {
	try {
		const saved = getChatDraftItem(draftKey);
		if (saved) return JSON.parse(saved) as CommentDraft;
	} catch {
		// Without storage the draft lives on this page only.
	}
	return { body: "", mentions: [] };
}

export interface PostedComment {
	text: string;
	pickedMentions: WorkItemCommentMention[];
}

/** Writes a comment that can name people and tedis, on a task or on a file. */
export function CommentComposer({
	draftKey,
	post,
	label,
	placeholder,
	submitLabel,
	reply = false,
	autoFocus = false,
	refocus = true,
	onCancel,
	mentionPeople,
	files,
}: {
	/** Where an unsent comment is kept. */
	draftKey: string;
	post: (comment: PostedComment) => Promise<unknown>;
	label: string;
	placeholder: string;
	submitLabel: string;
	reply?: boolean;
	autoFocus?: boolean;
	/** Return to the empty field after posting. */
	refocus?: boolean;
	onCancel?: () => void;
	mentionPeople?: readonly {
		id: string;
		name: string;
		email?: string;
		preferred?: boolean;
	}[];
	/** Lets the comment carry photos and files; `post` uploads them. */
	files?: PickedTaskFiles;
}) {
	const [draft, setDraft] = useState(() => readDraft(draftKey));
	const { body, mentions } = draft;
	const changeDraft = (next: CommentDraft) => {
		setDraft(next);
		try {
			setChatDraftItem(draftKey, next.body ? JSON.stringify(next) : "");
		} catch {
			// Without storage the draft lives on this page only.
		}
	};
	const [caret, setCaret] = useState<number | null>(null);
	const [dismissed, setDismissed] = useState(false);
	const [index, setIndex] = useState(0);
	const textarea = useRef<HTMLTextAreaElement>(null);
	/** Where writing goes on after a name was picked. */
	const picked = useRef<number | null>(null);
	const listId = useId();
	const tedis = usePickableTedis();
	const found = caret === null ? null : workspaceChatCommand(body, caret);
	const trigger = found?.kind === "mention" ? found : null;
	const people = useChatMentionPeople(
		!mentionPeople && trigger !== null && !dismissed,
	);
	const matches = trigger
		? chatMentionMatches(trigger.query, tedis, mentionPeople ?? people)
		: [];
	const open = trigger !== null && !dismissed && matches.length > 0;
	const active = Math.min(index, matches.length - 1);
	const pick = (at: number) => {
		const recipient = matches[at];
		if (!trigger || !recipient) return;
		const next = insertChatMention(body, trigger, recipient.name);
		changeDraft({
			body: next.draft,
			mentions: [
				...moveMentions(mentions, body, next.draft).filter(
					(mention) =>
						mention.end <= trigger.start || mention.start >= next.end,
				),
				{
					start: trigger.start,
					end: next.end,
					...(recipient.kind === "tedi"
						? { tediId: recipient.id }
						: { userId: recipient.id }),
				},
			],
		});
		setCaret(next.caret);
		setDismissed(true);
		setIndex(0);
		picked.current = next.caret;
	};
	// At once: a letter typed before the caret is back would land at the end.
	useLayoutEffect(() => {
		const at = picked.current;
		if (at === null) return;
		picked.current = null;
		textarea.current?.focus();
		textarea.current?.setSelectionRange(at, at);
	});
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (!open) {
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				event.currentTarget.form?.requestSubmit();
			}
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			setIndex((active + step + matches.length) % matches.length);
		} else if (event.key === "Enter" || event.key === "Tab") {
			event.preventDefault();
			pick(active);
		} else if (event.key === "Escape") {
			event.preventDefault();
			setDismissed(true);
		}
	};
	const fieldId = useId();
	const filesOnly = !body.trim() && !!files?.picked.length;
	const comment = useMutation({
		mutationFn: post,
		onSuccess: () => {
			changeDraft({ body: "", mentions: [] });
			setCaret(null);
		},
	});
	useEffect(() => {
		if (!comment.isSuccess || !refocus) return;
		const frame = requestAnimationFrame(() => textarea.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [comment.isSuccess, refocus]);

	return (
		<form
			data-comment-composer=""
			className={
				reply
					? "grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2"
					: "grid gap-3"
			}
			onSubmit={(event) => {
				event.preventDefault();
				const withoutLeadingSpace = body.trimStart();
				const text = withoutLeadingSpace.trimEnd();
				if (comment.isPending) return;
				if (filesOnly) {
					// Lists and agents read the text, so it names the files.
					comment.mutate({
						text: files.picked
							.map(({ file }) => file.name)
							.join(", ")
							.slice(0, 10_000),
						pickedMentions: [],
					});
					return;
				}
				if (!text) return;
				const trimOffset = body.length - withoutLeadingSpace.length;
				comment.mutate({
					text,
					pickedMentions: mentions
						.map((mention) => ({
							...mention,
							start: mention.start - trimOffset,
							end: Math.min(mention.end - trimOffset, text.length),
						}))
						.filter(({ start, end }) => end > start + 1)
						.sort((a, b) => a.start - b.start),
				});
			}}
		>
			<Label htmlFor={fieldId} className={reply ? "sr-only" : undefined}>
				{label}
			</Label>
			{open && textarea.current && caret !== null ? (
				<WorkspaceChatCommandMenu
					input={textarea.current}
					caret={caret}
					draft={body}
					scrollTop={0}
					kind="mention"
					listId={listId}
					items={matches.map((recipient) => ({
						id: `${recipient.kind}:${recipient.id}`,
						title: recipient.name,
						detail: recipient.kind === "person" ? "Person" : "Tedi",
					}))}
					activeIndex={active}
					loading={false}
					error={false}
					onDismiss={() => setDismissed(true)}
					onRetry={() => undefined}
					onHighlight={setIndex}
					onSelect={pick}
				/>
			) : null}
			<Textarea
				id={fieldId}
				ref={textarea}
				value={body}
				aria-autocomplete="list"
				aria-controls={open ? listId : undefined}
				onKeyDown={onKeyDown}
				onSelect={(event) => {
					setCaret(event.currentTarget.selectionStart);
					setDismissed(false);
					setIndex(0);
				}}
				onChange={(event) => {
					changeDraft({
						body: event.target.value,
						mentions: moveMentions(mentions, body, event.target.value),
					});
					setCaret(event.target.selectionStart);
					setDismissed(false);
					setIndex(0);
				}}
				onPaste={(event) => {
					const pasted = Array.from(event.clipboardData.files);
					// Copied table cells carry a picture of themselves beside the text.
					if (
						!files ||
						!pasted.length ||
						event.clipboardData.getData("text/plain")
					)
						return;
					event.preventDefault();
					files.add(pasted);
				}}
				maxLength={10000}
				disabled={comment.isPending}
				className={cn(
					reply && "min-h-11 max-h-32 rounded-2xl text-base",
					"pointer-coarse:text-base",
					"[[data-touch-keyboard]_&]:max-h-[max(4rem,calc(var(--viewport-tedix-height)*0.28))] [[data-touch-keyboard]_&]:resize-none",
				)}
				rows={reply ? 1 : undefined}
				placeholder={placeholder}
				autoFocus={autoFocus}
			/>
			{comment.error ? (
				<p
					role="alert"
					className={reply ? "col-span-full row-start-2" : undefined}
				>
					{errorMessage(comment.error, "Your comment couldn't be posted.")}
					<span className="block">Your draft is saved here.</span>
				</p>
			) : null}
			{files && !reply ? (
				<TaskFilePicker files={files} disabled={comment.isPending} />
			) : null}
			<div className="flex items-center gap-2">
				<Button
					data-comment-submit=""
					className={reply ? "size-11 shrink-0 rounded-full p-0" : undefined}
					loading={comment.isPending}
					type="submit"
					disabled={(!body.trim() && !filesOnly) || comment.isPending}
				>
					{reply ? (
						<>
							<PaperPlaneTilt aria-hidden size={20} />
							<span className="sr-only">{submitLabel}</span>
						</>
					) : (
						submitLabel
					)}
				</Button>
				{onCancel ? (
					<Button
						type="button"
						variant="ghost"
						disabled={comment.isPending}
						onClick={() => {
							changeDraft({ body: "", mentions: [] });
							onCancel();
						}}
					>
						Cancel
					</Button>
				) : null}
			</div>
			{files && reply ? (
				<TaskFilePicker
					files={files}
					disabled={comment.isPending}
					className="col-span-full"
				/>
			) : null}
		</form>
	);
}
