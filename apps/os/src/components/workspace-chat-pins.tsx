import { germanCopy } from "@/shared/os-copy-de";
import { CaretRight, PushPin, PushPinSlash } from "@phosphor-icons/react";
import {
	CHAT_PIN_NOTE_MAX,
	type WorkspaceChatPin,
	type WorkspaceChatPinTarget,
} from "@tedix/api-contract/schemas/workspace-chat-pins";
import {
	createContext,
	use,
	useEffect,
	useRef,
	useState,
	type FormEvent,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useWorkspaceChatAuthor } from "./workspace-chat-author";

export interface ChatPinActions {
	pins: readonly WorkspaceChatPin[];
	/** `note: null` unpins. Absent for someone who can only read the chat. */
	setPin:
		| ((target: WorkspaceChatPinTarget, note: string | null) => void)
		| null;
}

export const ChatPinsContext = createContext<ChatPinActions>({
	pins: [],
	setPin: null,
});

const samePin = (a: WorkspaceChatPinTarget, b: WorkspaceChatPinTarget) =>
	a.turnId === b.turnId && a.part === b.part && a.messageId === b.messageId;

const pinKey = (pin: WorkspaceChatPinTarget) =>
	`${pin.turnId}:${pin.part}:${pin.messageId ?? ""}`;

/** Pin or unpin beside a message; pinning asks for a short note why. */
export function PinMessageButton(target: WorkspaceChatPinTarget) {
	const { pins, setPin } = use(ChatPinsContext);
	const [open, setOpen] = useState(false);
	const [note, setNote] = useState("");
	// Pinning swaps the button, so the keyboard would lose its place.
	const refocus = useRef(false);
	if (!setPin) return null;
	if (pins.some((pin) => samePin(pin, target)))
		return (
			<Button
				aria-label={germanCopy("Unpin message", "Nachricht lösen")}
				icon={<PushPin size={16} weight="fill" />}
				onClick={() => setPin(target, null)}
				ref={(node: HTMLButtonElement | null) => {
					if (!node || !refocus.current) return;
					refocus.current = false;
					node.focus();
				}}
				size="icon-sm"
				title={germanCopy("Unpin message", "Nachricht lösen")}
				variant="ghost"
			/>
		);
	const save = (event: FormEvent) => {
		event.preventDefault();
		refocus.current = true;
		setPin(target, note.trim());
		setOpen(false);
		setNote("");
	};
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<Button
						aria-label={germanCopy("Pin message", "Nachricht anheften")}
						icon={<PushPin size={16} />}
						size="icon-sm"
						title={germanCopy("Pin message", "Nachricht anheften")}
						variant="ghost"
					/>
				}
			/>
			<PopoverContent className="w-80" align="end">
				<form className="grid gap-2" onSubmit={save}>
					<Input
						autoFocus
						label={germanCopy(
							"Why pin it? (optional)",
							"Warum anheften? (optional)",
						)}
						maxLength={CHAT_PIN_NOTE_MAX}
						onChange={(event) => setNote(event.target.value)}
						placeholder={germanCopy("Agreed price", "Vereinbarter Preis")}
						value={note}
					/>
					<Text role="caption" tone="secondary">
						{germanCopy(
							"Everyone who can open this chat sees it. Nobody is notified.",
							"Alle, die diesen Chat öffnen können, sehen es. Niemand wird benachrichtigt.",
						)}
					</Text>
					<Button className="justify-self-end" size="sm" type="submit">
						{germanCopy("Pin", "Anheften")}
					</Button>
				</form>
			</PopoverContent>
		</Popover>
	);
}

function PinnedRow({
	pin,
	viewerId,
	tediNames,
	onOpen,
}: {
	pin: WorkspaceChatPin;
	viewerId: string | null;
	tediNames: Record<string, string>;
	onOpen: () => void;
}) {
	const { setPin } = use(ChatPinsContext);
	const { name } = useWorkspaceChatAuthor(pin.pinnedBy, "person", tediNames);
	const label = pin.note || pin.excerpt;
	return (
		<li className="flex min-w-0 items-start gap-1">
			<Button
				className="grid h-auto min-w-0 flex-1 justify-stretch gap-0.5 px-2 py-1.5 text-left"
				onClick={onOpen}
				type="button"
				variant="ghost"
			>
				<span className="truncate type-tedix-body text-kumo-default">
					{label}
				</span>
				{pin.note ? (
					<span className="truncate type-tedix-label text-kumo-subtle">
						{pin.excerpt}
					</span>
				) : null}
				<span className="truncate type-tedix-label text-kumo-subtle">
					{pin.part === "reply" ? germanCopy("Reply · ", "Antwort · ") : ""}
					{pin.pinnedBy === viewerId
						? germanCopy("Pinned by you", "Von dir angeheftet")
						: germanCopy(`Pinned by ${name}`, `Angeheftet von ${name}`)}{" "}
					·{" "}
					<time dateTime={pin.pinnedAt} title={absoluteTime(pin.pinnedAt)}>
						{relativeTime(pin.pinnedAt)}
					</time>
				</span>
			</Button>
			{setPin ? (
				<Button
					aria-label={germanCopy(`Unpin ${label}`, `${label} lösen`)}
					icon={<PushPinSlash size={16} />}
					onClick={() => setPin(pin, null)}
					size="icon-sm"
					title={germanCopy("Unpin", "Lösen")}
					variant="ghost"
				/>
			) : null}
		</li>
	);
}

/** The small list above a chat; closed until someone opens it. */
export function PinnedMessages({
	viewerId,
	tediNames,
	onOpen,
}: {
	viewerId: string | null;
	tediNames: Record<string, string>;
	onOpen: (pin: WorkspaceChatPin) => void;
}) {
	const { pins } = use(ChatPinsContext);
	const [open, setOpen] = useState(false);
	const newest = pins[0];
	if (!newest) return null;
	return (
		<section
			aria-label={germanCopy("Pinned messages", "Angeheftete Nachrichten")}
			className="workspace-chat-pins shrink-0 border-b border-kumo-line px-3 py-1"
		>
			<Collapsible open={open} onOpenChange={setOpen}>
				<CollapsibleTrigger className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left type-tedix-label text-kumo-default pointer-coarse:min-h-11">
					<PushPin aria-hidden size={14} />
					<span className="shrink-0">
						{germanCopy("Pinned", "Angeheftet")} ({pins.length})
					</span>
					<span className="min-w-0 flex-1 truncate text-kumo-subtle">
						{open ? "" : newest.note || newest.excerpt}
					</span>
					<CaretRight aria-hidden className={open ? "rotate-90" : ""} />
				</CollapsibleTrigger>
				<CollapsibleContent>
					<ul className="m-0 grid max-h-[35vh] list-none gap-0.5 overflow-y-auto p-0 pb-1">
						{pins.map((pin) => (
							<PinnedRow
								key={pinKey(pin)}
								pin={pin}
								viewerId={viewerId}
								tediNames={tediNames}
								onOpen={() => {
									setOpen(false);
									onOpen(pin);
								}}
							/>
						))}
					</ul>
				</CollapsibleContent>
			</Collapsible>
		</section>
	);
}

/** The pinned message inside its turn's row. */
export function pinnedElement(row: Element, target: WorkspaceChatPinTarget) {
	const part = target.messageId
		? `[data-added-message-id="${CSS.escape(target.messageId)}"]`
		: target.part === "reply"
			? ".workspace-chat-reply"
			: null;
	return (part ? row.querySelector(part) : null) ?? row;
}

/** Opens a pinned message, loading earlier pages until its turn is here. */
export function usePinJump({
	turnIds,
	hasEarlier,
	connected,
	seen,
	onLoadEarlier,
	onFound,
}: {
	turnIds: readonly string[];
	hasEarlier: boolean;
	connected: boolean;
	seen: ReadonlySet<number>;
	onLoadEarlier: () => void;
	onFound: (index: number, pin: WorkspaceChatPinTarget) => void;
}) {
	const [wanted, setWanted] = useState<WorkspaceChatPinTarget>();
	const askedBefore = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!wanted) return;
		const index = turnIds.indexOf(wanted.turnId);
		if (index >= 0) {
			setWanted(undefined);
			onFound(index, wanted);
			return;
		}
		if (!hasEarlier || !connected) return setWanted(undefined);
		// One page per cursor, also when a page brings no new turns.
		let before = Infinity;
		for (const seq of seen) before = Math.min(before, seq);
		if (before === Infinity || askedBefore.current === before) return;
		askedBefore.current = before;
		onLoadEarlier();
	});
	return (pin: WorkspaceChatPinTarget) => {
		askedBefore.current = undefined;
		setWanted(pin);
	};
}
