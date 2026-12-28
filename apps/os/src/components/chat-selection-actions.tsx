import { ChatCircleDots, Quotes } from "@phosphor-icons/react";
import { type RefObject, useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";

/** The message box's own Markdown for a quoted passage. */
export function quoteMarkdown(text: string) {
	return `${text
		.split("\n")
		.map((line) => (line.trim() ? `> ${line}` : ">"))
		.join("\n")}\n\n`;
}

/** Quote or Ask in side chat, above the text a person selected in one reply. */
export function ChatSelectionActions({
	scroller,
	onQuote,
	onAskInSideChat,
}: {
	scroller: RefObject<HTMLDivElement | null>;
	onQuote?: (text: string) => void;
	onAskInSideChat?: (text: string) => void;
}) {
	const [selected, setSelected] = useState<{
		text: string;
		top: number;
		left: number;
	} | null>(null);
	const enabled = Boolean(onQuote || onAskInSideChat);
	useEffect(() => {
		const thread = scroller.current;
		const frame = thread?.parentElement;
		if (!enabled || !thread || !frame) return;
		let pressing = false;
		const read = () => {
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
			const box = range.getBoundingClientRect();
			const host = frame.getBoundingClientRect();
			// Above the passage, or below it where the header is in the way.
			const above = box.top - host.top - 40;
			setSelected({
				text,
				top: Math.min(
					above >= 4 ? above : box.bottom - host.top + 8,
					host.height - 40,
				),
				left: Math.min(
					Math.max(box.left - host.left, 8),
					Math.max(8, host.width - 240),
				),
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
		const hide = () => setSelected(null);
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
	const use = (action: (text: string) => void) => () => {
		action(selected.text);
		document.getSelection()?.removeAllRanges();
		setSelected(null);
	};
	return (
		<div
			role="toolbar"
			aria-label="Selected text"
			className="absolute z-20 flex gap-1 rounded-lg border border-kumo-line bg-kumo-base p-1 shadow-md"
			style={{ top: selected.top, left: selected.left }}
			// Pressing a button must not clear the selection first.
			onPointerDown={(event) => event.preventDefault()}
			onMouseDown={(event) => event.preventDefault()}
		>
			{onQuote ? (
				<Button
					icon={<Quotes aria-hidden />}
					onClick={use(onQuote)}
					size="xs"
					variant="ghost"
				>
					Quote
				</Button>
			) : null}
			{onAskInSideChat ? (
				<Button
					icon={<ChatCircleDots aria-hidden />}
					onClick={use(onAskInSideChat)}
					size="xs"
					variant="ghost"
				>
					Ask in side chat
				</Button>
			) : null}
		</div>
	);
}
