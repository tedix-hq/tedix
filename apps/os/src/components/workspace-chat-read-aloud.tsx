import {
	Crosshair,
	Pause,
	Play,
	SpeakerHigh,
	Stop,
} from "@phosphor-icons/react";
import {
	type RefObject,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	canReadAloud,
	loadReadAloudVoices,
	READ_ALOUD_SPEEDS,
	readAloud,
} from "@/lib/read-aloud";
import { type ReplyWords, replyWords } from "@/lib/read-aloud-follow";
import { speakablePieces } from "@/lib/read-aloud-text";
import { formatNumber } from "@/lib/format";

function useReadAloud() {
	return useSyncExternalStore(readAloud.subscribe, readAloud.getSnapshot);
}

/** Beside a finished reply: read it with the device's voice, or stop. */
export function ReadAloudButton({ id, text }: { id: string; text: string }) {
	const reading = useSyncExternalStore(
		readAloud.subscribe,
		() => readAloud.getSnapshot().id === id,
	);
	useEffect(loadReadAloudVoices, []);
	if (!canReadAloud()) return null;
	const label = reading ? "Stop reading" : "Read aloud";
	return (
		<Button
			aria-label={label}
			aria-pressed={reading}
			icon={
				reading ? <Stop size={16} weight="fill" /> : <SpeakerHigh size={16} />
			}
			onClick={() => (reading ? readAloud.stop(id) : readAloud.start(id, text))}
			size="icon-sm"
			title={label}
			variant="ghost"
		/>
	);
}

/**
 * The player above the message box, for a reply of this chat. Leaving the
 * chat takes the reply out of `replyIds` or unmounts the player, and either
 * stops the reading.
 */
export function ReadAloudBar({
	replyIds,
	thread,
}: {
	replyIds: readonly string[];
	/** Holds the replies, whose words are followed as they are read. */
	thread?: RefObject<HTMLElement | null>;
}) {
	const state = useReadAloud();
	const reading = state.id && replyIds.includes(state.id) ? state.id : null;
	const follow = useFollowedReply(reading, thread);
	useEffect(() => {
		if (!reading) return;
		// Media events do not bubble: only a capture listener hears a video start.
		const pause = () => readAloud.pause();
		document.addEventListener("play", pause, true);
		return () => {
			document.removeEventListener("play", pause, true);
		};
	}, [reading]);
	useEffect(() => {
		if (reading) return () => readAloud.stop(reading);
	}, [reading]);
	if (!reading) return null;
	const toggle = state.paused ? "Resume reading" : "Pause reading";
	return (
		<div
			aria-label="Read aloud"
			className="workspace-chat-read-aloud"
			data-testid="workspace-chat-read-aloud"
			role="toolbar"
		>
			<Button
				aria-label={toggle}
				icon={
					state.paused ? (
						<Play size={16} weight="fill" />
					) : (
						<Pause size={16} weight="fill" />
					)
				}
				onClick={() => (state.paused ? readAloud.resume() : readAloud.pause())}
				size="icon-sm"
				title={toggle}
				variant="ghost"
			/>
			<Text
				as="span"
				role="control"
				className="workspace-chat-read-aloud-label"
			>
				{state.paused ? "Paused" : "Reading aloud"}
			</Text>
			{follow.away ? (
				<Button
					icon={<Crosshair size={16} aria-hidden />}
					onClick={follow.back}
					size="sm"
					variant="ghost"
				>
					Back to the word
				</Button>
			) : null}
			<Select
				value={String(state.speed)}
				onValueChange={(value) => readAloud.setSpeed(Number(value))}
			>
				<SelectTrigger aria-label="Read-aloud speed" size="sm">
					<SelectValue>{formatNumber(state.speed)}×</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{READ_ALOUD_SPEEDS.map((speed) => (
						<SelectItem key={speed} value={String(speed)}>
							{formatNumber(speed)}×
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Button
				aria-label="Stop reading"
				icon={<Stop size={16} weight="fill" />}
				onClick={() => readAloud.stop()}
				size="icon-sm"
				title="Stop reading"
				variant="ghost"
			/>
		</div>
	);
}

const HIGHLIGHTS = ["read-aloud-paragraph", "read-aloud-word"] as const;
const PARAGRAPH = "p, li, h1, h2, h3, h4, h5, h6, tr";

function highlight(name: (typeof HIGHLIGHTS)[number], range: Range | null) {
	if (typeof CSS === "undefined" || !CSS.highlights) return;
	if (range) CSS.highlights.set(name, new Highlight(range));
	else CSS.highlights.delete(name);
}

function placeUnder(event: MouseEvent): [Node, number] | null {
	if (document.caretPositionFromPoint) {
		const place = document.caretPositionFromPoint(event.clientX, event.clientY);
		return place ? [place.offsetNode, place.offset] : null;
	}
	const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
	return range ? [range.startContainer, range.startOffset] : null;
}

/**
 * Marks the paragraph and the word being read and keeps them in view until the
 * person scrolls away. A click on a word of the reply reads on from there.
 */
function useFollowedReply(
	reading: string | null,
	thread: RefObject<HTMLElement | null> | undefined,
) {
	const [away, setAway] = useState(false);
	const following = useRef(true);
	const draw = useRef<() => void>(undefined);
	useEffect(() => {
		const host = thread?.current;
		if (!reading || !host) return;
		following.current = true;
		setAway(false);
		let words: ReplyWords | null = null;
		const matched = () => {
			if (!words?.current()) words = replyWords(reading, readAloud.getPieces());
			return words;
		};
		const show = () => {
			const { piece, at } = readAloud.getPosition();
			const reply = matched();
			const word = reply?.find(piece, at ?? 0) ?? null;
			const range = word && reply ? reply.range(word) : null;
			const start = range?.startContainer.parentElement;
			const block = start?.closest(PARAGRAPH);
			const paragraph = block ? document.createRange() : null;
			if (paragraph) paragraph.selectNodeContents(block!);
			highlight("read-aloud-paragraph", paragraph);
			highlight("read-aloud-word", at === null ? null : range);
			if (!range || !following.current) return;
			const scroller = start?.closest(".workspace-chat-thread");
			if (!scroller) return;
			const view = scroller.getBoundingClientRect();
			const line = range.getBoundingClientRect();
			if (
				line.top < view.top + 48 ||
				line.bottom > view.bottom - view.height / 4
			)
				scroller.scrollTo({
					top: scroller.scrollTop + line.top - view.top - view.height / 3,
					behavior: "smooth",
				});
		};
		draw.current = show;
		const left = (event: Event) => {
			const target = event.target as Element;
			if (!target.closest?.(".workspace-chat-thread")) return;
			// Pressing the thread itself, not its text, is the scroll bar.
			if (
				event.type === "pointerdown" &&
				!target.matches(".workspace-chat-thread")
			)
				return;
			if (
				event instanceof KeyboardEvent &&
				!/^(Page(Up|Down)|Home|End|Arrow(Up|Down))$/.test(event.key)
			)
				return;
			following.current = false;
			setAway(true);
		};
		const pick = (event: MouseEvent) => {
			const target = event.target as Element;
			if (
				event.defaultPrevented ||
				target.closest("a, button, input, textarea, pre") ||
				!document.getSelection()?.isCollapsed ||
				target
					.closest(".workspace-chat-prose")
					?.closest<HTMLElement>("[data-chat-turn-id]")?.dataset.chatTurnId !==
					reading
			)
				return;
			const place = placeUnder(event);
			const word = place && matched()?.wordAt(...place);
			if (!word) return;
			following.current = true;
			setAway(false);
			readAloud.jump(word.piece, word.from);
		};
		const scrolls = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
		for (const name of scrolls)
			host.addEventListener(name, left, { passive: true });
		host.addEventListener("click", pick);
		const stop = readAloud.subscribePosition(show);
		show();
		return () => {
			stop();
			for (const name of scrolls) host.removeEventListener(name, left);
			host.removeEventListener("click", pick);
			for (const name of HIGHLIGHTS) highlight(name, null);
			draw.current = undefined;
		};
	}, [reading, thread]);
	return {
		away,
		back: () => {
			following.current = true;
			setAway(false);
			draw.current?.();
		},
	};
}

/** Reads a reply from a place in it, such as the start of a selection. */
export function readReplyFrom(
	id: string,
	markdown: string,
	node: Node,
	offset: number,
) {
	const word = replyWords(id, speakablePieces(markdown))?.wordAt(node, offset);
	readAloud.start(
		id,
		markdown,
		word ? { piece: word.piece, from: word.from } : undefined,
	);
}
