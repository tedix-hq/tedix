import { ArrowUp } from "@phosphor-icons/react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/kumo/button";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { isImeComposing } from "@/lib/keyboard";

export function ownMessageMarks(
	turns: readonly ChatTurn[],
	repeatedPrompts: readonly boolean[],
	viewerId: string | null,
) {
	return turns.flatMap((turn, index) => {
		if (
			repeatedPrompts[index] ||
			turn.authorKind !== "person" ||
			(turn.authorId !== viewerId && turn.authorId !== "") ||
			turn.importedSender ||
			turn.cleared ||
			turn.runReport ||
			turn.commandReport ||
			turn.handedFrom ||
			turn.plainNotice ||
			(!turn.text && !turn.attachments?.length)
		)
			return [];
		const text = turn.text.replace(/\s+/g, " ").trim() || "Files attached";
		return [
			{
				id: turn.turnId,
				index,
				preview: text.length > 140 ? `${text.slice(0, 140)}…` : text,
			},
		];
	});
}

export function WorkspaceChatMessageRail({
	marks,
	scroller,
	seen,
	hasEarlier,
	connected,
	onLoadEarlier,
	onJump,
}: {
	marks: ReturnType<typeof ownMessageMarks>;
	scroller: RefObject<HTMLDivElement | null>;
	seen: ReadonlySet<number>;
	hasEarlier: boolean;
	connected: boolean;
	onLoadEarlier: () => void;
	onJump: (index: number, id: string) => void;
}) {
	const list = useRef<HTMLDivElement>(null);
	const earlierButton = useRef<HTMLButtonElement>(null);
	const [activeId, setActiveId] = useState<string>();
	const [focusedId, setFocusedId] = useState<string>();
	const [hoveredId, setHoveredId] = useState<string>();
	const [beforeId, setBeforeId] = useState<string>();
	const requestedCursor = useRef<number | undefined>(undefined);
	const currentId = focusedId ?? activeId;
	const tabbableId =
		marks.find((mark) => mark.id === currentId)?.id ?? marks.at(-1)?.id;
	const preview = marks.find((mark) => mark.id === (hoveredId ?? focusedId));

	useLayoutEffect(() => {
		const node = scroller.current;
		if (!node) return;
		const ids = new Set(marks.map((mark) => mark.id));
		const measure = () => {
			if (!list.current?.clientWidth) return;
			const bounds = node.getBoundingClientRect();
			const top = bounds.top + 16;
			let previous: string | undefined;
			for (const row of node.querySelectorAll<HTMLElement>(
				"[data-chat-turn-id]",
			)) {
				if (row.parentElement !== node) continue;
				const id = row.dataset.chatTurnId;
				if (id === undefined || !ids.has(id)) continue;
				const rect = row.getBoundingClientRect();
				if (rect.bottom > top && rect.top < bounds.bottom) {
					setActiveId(id);
					return;
				}
				if (rect.top > top) break;
				previous = id;
			}
			setActiveId(previous);
		};
		measure();
		node.addEventListener("scroll", measure, { passive: true });
		const resize =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(measure);
		resize?.observe(node);
		return () => {
			node.removeEventListener("scroll", measure);
			resize?.disconnect();
		};
	}, [marks, scroller]);

	const markButton = (id: string) =>
		list.current?.querySelector<HTMLButtonElement>(
			`[data-message-mark="${CSS.escape(id)}"]`,
		);
	const jump = (mark: (typeof marks)[number]) => {
		requestedCursor.current = undefined;
		setBeforeId(undefined);
		onJump(mark.index, mark.id);
	};
	const select = (mark: (typeof marks)[number]) => {
		// The preview follows the keys, also while the pointer rests on a mark.
		setHoveredId(undefined);
		markButton(mark.id)?.focus({ preventScroll: true });
		jump(mark);
	};

	useLayoutEffect(() => {
		const viewport = list.current;
		const button = tabbableId && markButton(tabbableId);
		if (!viewport || !button) return;
		const bounds = viewport.getBoundingClientRect();
		const mark = button.getBoundingClientRect();
		if (mark.top < bounds.top) viewport.scrollTop += mark.top - bounds.top;
		else if (mark.bottom > bounds.bottom)
			viewport.scrollTop += mark.bottom - bounds.bottom;
	}, [tabbableId, marks]);

	useLayoutEffect(() => {
		if (beforeId === undefined) return;
		const boundary = marks.findIndex((mark) => mark.id === beforeId);
		const earlier = boundary > 0 ? marks[boundary - 1] : undefined;
		if (earlier) {
			if (document.activeElement === earlierButton.current)
				markButton(earlier.id)?.focus({ preventScroll: true });
			onJump(earlier.index, earlier.id);
		} else if (hasEarlier && connected && boundary === 0) {
			// A page can have replies and other people's prompts only.
			let cursor = Infinity;
			for (const seq of seen) cursor = Math.min(cursor, seq);
			if (cursor !== Infinity && cursor !== requestedCursor.current) {
				requestedCursor.current = cursor;
				onLoadEarlier();
			}
			return;
		} else if (
			document.activeElement === earlierButton.current &&
			!hasEarlier
		) {
			markButton(beforeId)?.focus({ preventScroll: true });
		}
		requestedCursor.current = undefined;
		setBeforeId(undefined);
	});

	const loadPrevious = () => {
		if (hasEarlier && connected && beforeId === undefined)
			setBeforeId(marks[0]?.id);
	};

	return (
		<nav
			aria-label="Your messages"
			className="workspace-chat-message-rail"
			onPointerLeave={() => setHoveredId(undefined)}
		>
			<div
				className="workspace-chat-message-rail-preview type-tedix-caption"
				aria-hidden
			>
				{preview?.preview}
			</div>
			<div className="workspace-chat-message-rail-controls">
				{hasEarlier || beforeId !== undefined ? (
					<Button
						ref={earlierButton}
						aria-label="Find an earlier message"
						aria-disabled={!connected || beforeId !== undefined}
						aria-busy={beforeId !== undefined}
						size="icon-xs"
						variant="ghost"
						onClick={loadPrevious}
						onKeyDown={(event) => {
							if (event.key !== "ArrowDown" || !marks[0]) return;
							event.preventDefault();
							select(marks[0]);
						}}
					>
						<ArrowUp aria-hidden />
					</Button>
				) : null}
				<div className="workspace-chat-message-marks" ref={list}>
					{marks.map((mark, index) => (
						<Button
							key={mark.id}
							className="workspace-chat-message-mark"
							data-message-mark={mark.id}
							aria-label={`Message ${index + 1}: ${mark.preview}`}
							aria-current={activeId === mark.id ? "location" : undefined}
							tabIndex={tabbableId === mark.id ? 0 : -1}
							size="icon-xs"
							variant="ghost"
							onClick={() => jump(mark)}
							onFocus={() => setFocusedId(mark.id)}
							onBlur={() => setFocusedId(undefined)}
							onPointerEnter={() => setHoveredId(mark.id)}
							onPointerLeave={() => setHoveredId(undefined)}
							onKeyDown={(event) => {
								if (
									isImeComposing(event) ||
									event.altKey ||
									event.ctrlKey ||
									event.metaKey ||
									(event.key !== "ArrowUp" && event.key !== "ArrowDown")
								)
									return;
								event.preventDefault();
								const next = marks[index + (event.key === "ArrowUp" ? -1 : 1)];
								if (next) select(next);
								else if (index === 0 && event.key === "ArrowUp" && hasEarlier) {
									earlierButton.current?.focus({ preventScroll: true });
									loadPrevious();
								}
							}}
						>
							<span aria-hidden />
						</Button>
					))}
				</div>
			</div>
		</nav>
	);
}
