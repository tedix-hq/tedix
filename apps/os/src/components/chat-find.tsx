import { CaretDown, CaretUp, MagnifyingGlass, X } from "@phosphor-icons/react";
import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";
import {
	type RefObject,
	useContext,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { hasOpenShortcutOverlay, isImeComposing } from "@/lib/keyboard";
import { ChatReadingContext } from "./chat-reading-context";

export function ChatFindButton({ className }: { className?: string }) {
	const reading = useContext(ChatReadingContext);
	if (!reading) return null;
	return (
		<Button
			aria-label={germanCopy("Find in chat", "Im Chat suchen")}
			className={className}
			aria-expanded={reading.findOpen}
			data-chat-find-trigger
			onClick={() => reading.setFindOpen(!reading.findOpen)}
			size="icon-sm"
			variant="ghost"
		>
			<MagnifyingGlass aria-hidden />
		</Button>
	);
}

export type ChatFindEntry = { id: string; prompt?: string; reply?: string };

export function ChatFindBar(props: {
	entries: ChatFindEntry[];
	scroller: RefObject<HTMLDivElement | null>;
	onJump?: (id: string) => void;
}) {
	const reading = useContext(ChatReadingContext);
	if (!reading?.findOpen) return null;
	return <OpenChatFind {...props} onClose={() => reading.setFindOpen(false)} />;
}

function OpenChatFind({
	entries,
	scroller,
	onJump,
	onClose,
}: {
	entries: ChatFindEntry[];
	scroller: RefObject<HTMLDivElement | null>;
	onJump?: (id: string) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [currentId, setCurrentId] = useState<string>();
	const input = useRef<HTMLInputElement>(null);
	const jumpFrame = useRef<number | undefined>(undefined);
	const needle = query.trim().toLowerCase();
	const matches = entries.filter(({ prompt, reply }) =>
		needle
			? [prompt, reply].some((text) => text?.toLowerCase().includes(needle))
			: Boolean(prompt?.trim()),
	);
	const index = matches.findIndex(({ id }) => id === currentId);
	const countLabel = needle
		? matches.length === 1
			? "match"
			: "matches"
		: matches.length === 1
			? "prompt"
			: "prompts";
	useEffect(() => input.current?.focus(), []);
	// Cmd or Ctrl+G steps through the matches from anywhere in the chat.
	const step = useEffectEvent((event: KeyboardEvent) => {
		if (
			event.defaultPrevented ||
			isImeComposingKey(event) ||
			!(event.metaKey || event.ctrlKey) ||
			event.altKey ||
			event.key.toLowerCase() !== "g" ||
			hasOpenShortcutOverlay()
		)
			return;
		event.preventDefault();
		move(event.shiftKey ? -1 : 1);
	});
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => step(event);
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	const close = () => {
		document
			.querySelector<HTMLButtonElement>("[data-chat-find-trigger]")
			?.focus();
		onClose();
	};
	const move = (offset: number) => {
		if (!matches.length) return;
		const next =
			index === -1
				? offset === 1
					? 0
					: matches.length - 1
				: (index + offset + matches.length) % matches.length;
		const { id } = matches[next]!;
		onJump?.(id);
		setCurrentId(id);
		if (jumpFrame.current !== undefined)
			cancelAnimationFrame(jumpFrame.current);
		jumpFrame.current = requestAnimationFrame(() => {
			const root = scroller.current;
			if (!root) return;
			const target = Array.from(
				root.querySelectorAll<HTMLElement>("[data-chat-find-id]"),
			).find((node) => node.dataset.chatFindId === id);
			if (!target) return;
			root
				.querySelector("[data-chat-find-current]")
				?.removeAttribute("data-chat-find-current");
			target.setAttribute("data-chat-find-current", "");
			root.scrollTop +=
				target.getBoundingClientRect().top - root.getBoundingClientRect().top;
		});
	};
	useEffect(() => {
		const root = scroller.current;
		return () => {
			if (jumpFrame.current !== undefined)
				cancelAnimationFrame(jumpFrame.current);
			root
				?.querySelector("[data-chat-find-current]")
				?.removeAttribute("data-chat-find-current");
		};
	}, [scroller, query]);
	return (
		<div className="flex shrink-0 items-center gap-1 border-kumo-line border-b px-2 py-1">
			<Input
				ref={input}
				size="sm"
				data-chat-find-input
				aria-label={germanCopy(
					"Find in loaded messages",
					"Geladene Nachrichten durchsuchen",
				)}
				placeholder={germanCopy("Find in chat", "Im Chat suchen")}
				type="search"
				onChange={(event) => {
					setQuery(event.target.value);
					setCurrentId(undefined);
				}}
				onKeyDown={(event) => {
					if (isImeComposing(event)) return;
					if (event.key === "Enter") {
						event.preventDefault();
						move(event.shiftKey ? -1 : 1);
					} else if (event.key === "Escape") {
						event.preventDefault();
						close();
					}
				}}
				value={query}
			/>
			<Text
				as="span"
				role="caption"
				tone="secondary"
				className="shrink-0"
				aria-live="polite"
			>
				{index >= 0
					? `${index + 1} / ${matches.length}`
					: `${matches.length} ${countLabel}`}
			</Text>
			<Button
				aria-label={
					needle
						? germanCopy("Previous match", "Vorheriger Treffer")
						: germanCopy("Previous prompt", "Vorherige Nachricht")
				}
				disabled={!matches.length}
				onClick={() => move(-1)}
				size="icon-sm"
				variant="ghost"
			>
				<CaretUp aria-hidden />
			</Button>
			<Button
				aria-label={
					needle
						? germanCopy("Next match", "Nächster Treffer")
						: germanCopy("Next prompt", "Nächste Nachricht")
				}
				disabled={!matches.length}
				onClick={() => move(1)}
				size="icon-sm"
				variant="ghost"
			>
				<CaretDown aria-hidden />
			</Button>
			<Button
				aria-label={germanCopy("Close find", "Suche schließen")}
				onClick={close}
				size="icon-sm"
				variant="ghost"
			>
				<X aria-hidden />
			</Button>
		</div>
	);
}
import { germanCopy } from "@/shared/os-copy-de";
