import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PaperPlaneTilt } from "@phosphor-icons/react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import {
	WorkspaceChatCommandMenu,
	workspaceChatCommand,
} from "@/components/workspace-chat-command-menu";
import { useActiveTedis } from "@/lib/use-tedi-names";
import { osApi } from "@/lib/api";
import { osQuery, workItemDetailQueryOptions } from "@/lib/os-query-options";

export function WorkItemCommentComposer({
	itemId,
	onPosted,
	reply = false,
}: {
	itemId: string;
	onPosted?: () => void;
	reply?: boolean;
}) {
	const [body, setBody] = useState("");
	const [caret, setCaret] = useState<number | null>(null);
	const [dismissed, setDismissed] = useState(false);
	const [index, setIndex] = useState(0);
	const textarea = useRef<HTMLTextAreaElement>(null);
	const listId = useId();
	const tedis = useActiveTedis();
	// The same @ picker as workspace chat; `/` skills are chat-only.
	const found = caret === null ? null : workspaceChatCommand(body, caret);
	const trigger = found?.kind === "mention" ? found : null;
	const matches = trigger
		? tedis
				.filter((tedi) =>
					tedi.name.toLowerCase().startsWith(trigger.query.toLowerCase()),
				)
				.slice(0, 6)
		: [];
	const open = trigger !== null && !dismissed && matches.length > 0;
	const active = Math.min(index, matches.length - 1);
	const pick = (at: number) => {
		const tedi = matches[at];
		if (!trigger || !tedi) return;
		const before = body.slice(0, trigger.start);
		const after = body.slice(trigger.end);
		const space = /^\s/.test(after) ? "" : " ";
		const inserted = `${before}@${tedi.name}${space}`;
		setBody(inserted + after);
		setCaret(inserted.length);
		setDismissed(true);
		setIndex(0);
		const field = textarea.current;
		if (field)
			requestAnimationFrame(() => {
				field.focus();
				field.setSelectionRange(inserted.length, inserted.length);
			});
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (!open || event.nativeEvent.isComposing) return;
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
	const client = useQueryClient();
	const comment = useMutation({
		mutationFn: (text: string) =>
			osApi.workItems.addComment({
				id: itemId,
				body: text,
				...(reply ? { metadata: { activityKind: "reply" } } : {}),
			}),
		onSuccess: async () => {
			setBody("");
			setCaret(null);
			await Promise.all([
				client.invalidateQueries({
					queryKey: workItemDetailQueryOptions(itemId).queryKey,
				}),
				client.invalidateQueries({
					queryKey: osQuery.workItems.key(),
				}),
			]);
			onPosted?.();
		},
	});
	return (
		<form
			className={
				reply
					? "grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2"
					: "grid gap-3"
			}
			onSubmit={(event) => {
				event.preventDefault();
				if (body.trim() && !comment.isPending) comment.mutate(body.trim());
			}}
		>
			<Label htmlFor={fieldId} className={reply ? "sr-only" : undefined}>
				{onPosted ? "Your update" : "Add a comment"}
			</Label>
			{open && textarea.current && caret !== null ? (
				<WorkspaceChatCommandMenu
					input={textarea.current}
					caret={caret}
					draft={body}
					scrollTop={0}
					kind="mention"
					listId={listId}
					items={matches.map((tedi) => ({ id: tedi.id, title: tedi.name }))}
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
					setBody(event.target.value);
					setCaret(event.target.selectionStart);
					setDismissed(false);
					setIndex(0);
				}}
				maxLength={10000}
				disabled={comment.isPending}
				className={
					reply ? "min-h-11 max-h-32 rounded-2xl text-base" : undefined
				}
				rows={reply ? 1 : undefined}
				placeholder={
					reply ? "Add a comment…" : "Share an update or ask a question"
				}
			/>
			{comment.error ? (
				<p
					role="alert"
					className={reply ? "col-span-full row-start-2" : undefined}
				>
					{comment.error.message}. Your draft is saved here.
				</p>
			) : null}
			<Button
				className={reply ? "size-11 shrink-0 rounded-full p-0" : undefined}
				loading={comment.isPending}
				type="submit"
				disabled={!body.trim() || comment.isPending}
			>
				{reply ? (
					<>
						<PaperPlaneTilt aria-hidden size={20} />
						<span className="sr-only">Post comment</span>
					</>
				) : onPosted ? (
					"Post update"
				) : (
					"Post comment"
				)}
			</Button>
		</form>
	);
}
