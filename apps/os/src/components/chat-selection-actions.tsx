import {
	ChatCircleDots,
	ChatText,
	Quotes,
	SpeakerHigh,
} from "@phosphor-icons/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { germanCopy } from "@/shared/os-copy-de";

/** Quote, Comment, Ask in side chat or Read from here, above the text a person selected in one reply. */
export function ChatSelectionActions({
	scroller,
	onQuote,
	onAskInSideChat,
	onReadFrom,
}: {
	scroller: RefObject<HTMLDivElement | null>;
	onQuote?: (text: string, comment?: string) => void;
	onAskInSideChat?: (text: string) => void;
	/** Reads the reply aloud from a place in it; `null` when it cannot be read. */
	onReadFrom?: (replyId: string) => ((node: Node, at: number) => void) | null;
}) {
	const [selected, setSelected] = useState<{
		text: string;
		top: number;
		left: number;
		/** The size of the thread the bar sits in. */
		width: number;
		room: number;
		read: (() => void) | null;
	} | null>(null);
	const [comment, setComment] = useState<string | null>(null);
	// Typing a comment moves the selection into its field; the passage stays.
	const commenting = useRef(false);
	commenting.current = comment !== null;
	const readFrom = useRef(onReadFrom);
	readFrom.current = onReadFrom;
	const enabled = Boolean(onQuote || onAskInSideChat || onReadFrom);
	useEffect(() => {
		const thread = scroller.current;
		const frame = thread?.parentElement;
		if (!enabled || !thread || !frame) return;
		let pressing = false;
		const read = () => {
			if (commenting.current) return;
			const selection = document.getSelection();
			const range =
				selection && !selection.isCollapsed ? selection.getRangeAt(0) : null;
			const node = range?.commonAncestorContainer;
			const element = node instanceof Element ? node : node?.parentElement;
			const reply = element?.closest(".workspace-chat-prose");
			const text = selection?.toString().trim();
			if (!range || !text || !reply || !thread.contains(reply)) {
				setSelected(null);
				return;
			}
			const replyId = reply.closest<HTMLElement>("[data-chat-turn-id]")?.dataset
				.chatTurnId;
			const readAt = replyId ? readFrom.current?.(replyId) : null;
			const { startContainer, startOffset } = range;
			const box = range.getBoundingClientRect();
			const host = frame.getBoundingClientRect();
			// Above the passage, or below it where the header is in the way. Under
			// a finger the bar is taller, and the phone puts its own bar above.
			const above = window.matchMedia?.("(pointer: coarse)").matches
				? -1
				: box.top - host.top - 40;
			setSelected({
				text,
				top: Math.min(
					above >= 4 ? above : box.bottom - host.top + 8,
					host.height - 56,
				),
				left: Math.min(
					Math.max(box.left - host.left, 8),
					Math.max(8, host.width - 440),
				),
				width: host.width,
				room: host.height,
				read: readAt ? () => readAt(startContainer, startOffset) : null,
			});
		};
		const onDown = (event: PointerEvent) => {
			pressing = thread.contains(event.target as Node);
		};
		const onUp = () => {
			pressing = false;
			// The browser settles a click's selection after this event.
			requestAnimationFrame(read);
		};
		const onChange = () => {
			// While the pointer drags, the bar would chase the selection.
			if (!pressing) read();
		};
		let scrolled = thread.scrollTop;
		const hide = () => {
			const moved = thread.scrollTop - scrolled;
			scrolled = thread.scrollTop;
			// An open comment box stays with its quote.
			if (commenting.current)
				setSelected((current) =>
					current ? { ...current, top: current.top - moved } : current,
				);
			else setSelected(null);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("pointerup", onUp);
		document.addEventListener("selectionchange", onChange);
		thread.addEventListener("scroll", hide, { passive: true });
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("pointerup", onUp);
			document.removeEventListener("selectionchange", onChange);
			thread.removeEventListener("scroll", hide);
		};
	}, [enabled, scroller]);
	if (!selected) return null;
	const close = () => {
		document.getSelection()?.removeAllRanges();
		setComment(null);
		setSelected(null);
	};
	const use = (action: (text: string) => void) => () => {
		action(selected.text);
		close();
	};
	if (comment !== null && onQuote) {
		const add = () => {
			if (!comment.trim()) return;
			onQuote(selected.text, comment.trim());
			close();
		};
		return (
			<form
				aria-label="Comment on the selected text"
				className="absolute z-20 grid w-80 max-w-[calc(100%-1rem)] gap-2 rounded-lg border border-kumo-line bg-kumo-base p-2 shadow-md"
				style={{
					top: Math.max(4, Math.min(selected.top, selected.room - 180)),
					left: Math.max(8, Math.min(selected.left, selected.width - 328)),
				}}
				onSubmit={(event) => {
					event.preventDefault();
					add();
				}}
			>
				<blockquote className="m-0 line-clamp-2 border-l-2 border-kumo-line pl-2 text-kumo-subtle type-tedix-label">
					{selected.text}
				</blockquote>
				<Textarea
					aria-label="Your comment"
					autoFocus
					onChange={(event) => setComment(event.target.value)}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) return;
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							close();
						} else if (event.key === "Enter" && !event.shiftKey) {
							event.preventDefault();
							add();
						}
					}}
					placeholder="Your comment"
					rows={2}
					value={comment}
				/>
				<div className="flex justify-end gap-1">
					<Button onClick={close} size="sm" type="button" variant="ghost">
						Cancel
					</Button>
					<Button disabled={!comment.trim()} size="sm" type="submit">
						Add to message
					</Button>
				</div>
			</form>
		);
	}
	return (
		<div
			role="toolbar"
			aria-label="Selected text"
			className="absolute z-20 flex max-w-[calc(100%-1rem)] flex-wrap gap-1 rounded-lg border border-kumo-line bg-kumo-base p-1 shadow-md"
			style={{ top: selected.top, left: selected.left }}
			// Pressing a button must not clear the selection first.
			onPointerDown={(event) => event.preventDefault()}
			onMouseDown={(event) => event.preventDefault()}
		>
			{onQuote ? (
				<Button
					icon={<Quotes aria-hidden />}
					onClick={use((text) => onQuote(text))}
					size="xs"
					variant="ghost"
				>
					Quote
				</Button>
			) : null}
			{onQuote ? (
				<Button
					icon={<ChatText aria-hidden />}
					onClick={() => setComment("")}
					size="xs"
					variant="ghost"
				>
					Comment
				</Button>
			) : null}
			{onAskInSideChat ? (
				<Button
					icon={<ChatCircleDots aria-hidden />}
					onClick={use(onAskInSideChat)}
					size="xs"
					variant="ghost"
				>
					{germanCopy("Ask in side chat", "Im Nebenchat fragen")}
				</Button>
			) : null}
			{selected.read ? (
				<Button
					icon={<SpeakerHigh aria-hidden />}
					onClick={use(() => selected.read?.())}
					size="xs"
					variant="ghost"
				>
					Read from here
				</Button>
			) : null}
		</div>
	);
}
