import { ChatCircleText } from "@phosphor-icons/react";
import {
	ASK_ANSWERS,
	ASK_FAILED,
	type AskArea,
	type AskFile,
	type AskPoint,
} from "@tedix/api-contract/utils/browser-ask";
import {
	type PointerEvent,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { askInChat } from "@/lib/browser-ask";
import type {
	CloudBrowserPageInput,
	ElementChoice,
} from "@/lib/cloud-browser-page-input";

type Choosing = {
	frame: number;
	choice: ElementChoice;
	/** Where the person clicked before the page changed. */
	last?: AskPoint;
	/**
	 * Ends the choice, with the clicked place unless it was cancelled. `asItIs`
	 * takes what is there now, for a part that never stays the same.
	 */
	onEnd: (point?: AskPoint, asItIs?: boolean) => void;
};

/**
 * Takes the page, a selection or a clicked element from the cloud browser into
 * the message the person is writing. Only their own click starts it, and only
 * while they have control.
 */
export function useCloudBrowserAsk(
	input: CloudBrowserPageInput,
	/** The view the person controls; none while the tedi works. */
	view: string | undefined,
	/** Set where the browser covers the chat. */
	onClose?: () => void,
) {
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [choosing, setChoosing] = useState<Choosing>();
	const running = useRef(0);

	async function take(read: () => Promise<AskFile[] | string | undefined>) {
		if (!view) {
			setNote("Take control first, then ask about the page.");
			return;
		}
		const mine = ++running.current;
		setBusy(true);
		setNote("");
		let message = ASK_FAILED;
		try {
			const files = await read();
			// Control ended meanwhile, so this is no longer the person's page.
			if (mine !== running.current) return;
			if (typeof files === "string") message = files;
			else if (!files) message = "";
			else {
				const answer = askInChat(files);
				message = ASK_ANSWERS[answer];
				if (answer === "added") onClose?.();
			}
		} catch {
			// The page went away or did not answer.
		}
		if (mine !== running.current) return;
		setBusy(false);
		setNote(message);
	}
	useEffect(
		() => () => {
			running.current++;
			setBusy(false);
			setNote("");
			setChoosing((current) => void current?.onEnd());
		},
		[view],
	);
	return {
		busy,
		note,
		choosing,
		about: (kind: "page" | "selection") => take(() => input.ask(kind)),
		choose: () =>
			take(async () => {
				const mine = running.current;
				try {
					let last: AskPoint | undefined;
					for (let frame = 0; mine === running.current; frame++) {
						const result = await input.chooseElement(async (choice) => {
							if (mine !== running.current) return undefined;
							const { point, asItIs } = await new Promise<{
								point?: AskPoint;
								asItIs?: boolean;
							}>((resolve) =>
								setChoosing({
									choice,
									frame,
									last,
									onEnd: (point, asItIs) => resolve({ point, asItIs }),
								}),
							);
							last = point;
							return point && choice.pick(point, asItIs);
						});
						if (result !== null) return result;
					}
				} finally {
					if (mine === running.current) setChoosing(undefined);
				}
			}),
	};
}

export function CloudBrowserAskMenu({
	ask,
}: {
	ask: ReturnType<typeof useCloudBrowserAsk>;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label="Ask in the chat"
						title="Ask in the chat about this page"
						size="icon-sm"
						variant="ghost"
						disabled={ask.busy}
					/>
				}
			>
				<ChatCircleText aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem onClick={() => void ask.about("page")}>
					Ask about this page
				</DropdownMenuItem>
				<DropdownMenuItem onClick={() => void ask.about("selection")}>
					Ask about selection
				</DropdownMenuItem>
				<DropdownMenuItem onClick={() => void ask.choose()}>
					Click an element to ask about
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** A still of the page to click in, so the page itself gets no click. */
export function CloudBrowserElementChoice({ choice, onEnd, last }: Choosing) {
	const [area, setArea] = useState<AskArea | null>(null);
	const [picked, setPicked] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const pointer = useRef<AskPoint | null>(null);
	const outlining = useRef(false);

	const placeOf = (event: PointerEvent<HTMLElement>): AskPoint => {
		const { left, top, width } = event.currentTarget.getBoundingClientRect();
		return {
			x: (event.clientX - left) / width,
			y: (event.clientY - top) / width,
		};
	};
	async function outline() {
		if (outlining.current) return;
		outlining.current = true;
		try {
			while (pointer.current) {
				const at = pointer.current;
				const found = await choice.outline(at);
				if (pointer.current) setArea(found);
				if (pointer.current === at) break;
			}
		} catch {
			// The next move tries again.
		} finally {
			outlining.current = false;
		}
	}
	// Shows what "Add what is there now" would take.
	const outlineLast = useEffectEvent(() => {
		pointer.current = last ?? null;
		void outline();
	});
	useEffect(() => outlineLast(), []);
	const cancel = useEffectEvent(() => onEnd());
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			// Escape also closes the full-screen browser on a phone.
			event.preventDefault();
			event.stopPropagation();
			cancel();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, []);
	const percent = (value: number, of: number) => `${(value / of) * 100}%`;
	return (
		<div className="absolute inset-0 z-10 flex flex-col bg-kumo-base">
			<div className="flex shrink-0 items-center gap-2 border-kumo-line border-b px-3 py-1">
				<Text role="caption" className="min-w-0 flex-1">
					<span role="status">
						{picked
							? "Adding it to your message…"
							: last
								? "The page changed. Click again on the updated page."
								: "Click what you want to ask about"}
					</span>
				</Text>
				{last ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={picked}
						onClick={() => {
							pointer.current = null;
							setPicked(true);
							onEnd(last, true);
						}}
					>
						Add what is there now
					</Button>
				) : null}
				<Button
					size="sm"
					variant="secondary"
					disabled={picked}
					// The live page had the focus, and Escape would go to it.
					autoFocus
					onClick={() => onEnd()}
				>
					Cancel
				</Button>
			</div>
			<div className="grid min-h-0 flex-1 place-items-center p-2 [container-type:size]">
				<div
					data-slot="element-choice"
					className="relative cursor-crosshair touch-none overflow-hidden"
					style={{
						aspectRatio: `${choice.width} / ${choice.height}`,
						width: `min(100cqw, ${choice.width}px, ${(100 * choice.width) / choice.height}cqh)`,
					}}
					onPointerMove={(event) => {
						if (picked) return;
						pointer.current = placeOf(event);
						void outline();
					}}
					onPointerLeave={() => {
						pointer.current = null;
						if (!picked) setArea(null);
					}}
					onPointerUp={(event) => {
						if (!loaded || picked || event.button !== 0) return;
						pointer.current = null;
						setPicked(true);
						onEnd(placeOf(event));
					}}
				>
					<img
						src={choice.picture}
						onLoad={() => setLoaded(true)}
						alt="The page as it is now"
						draggable={false}
						className="size-full select-none"
					/>
					{area ? (
						<div
							aria-hidden
							className="pointer-events-none absolute border-2 border-kumo-brand bg-kumo-brand/15"
							style={{
								left: percent(area.x, choice.width),
								top: percent(area.y, choice.height),
								width: percent(area.width, choice.width),
								height: percent(area.height, choice.height),
							}}
						/>
					) : null}
				</div>
			</div>
		</div>
	);
}
