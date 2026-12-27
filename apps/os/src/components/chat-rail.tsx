import { ChatCircleDots, Monitor, Plus, X } from "@phosphor-icons/react";
import {
	type PointerEvent,
	type ReactNode,
	useEffect,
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
import type { ChatRailControls } from "./chat-reading-context";

const WIDTH_KEY = "tedix-chat-rail-width";
const DOCK_KEY = "tedix-chat-browser-docked";
const MIN_WIDTH = 360;

type Tab = "browser" | "side";

/** A side chat the rail can show as a tab. */
export type RailSideChat = {
	body: ReactNode;
	open: boolean;
	onOpenChange: (open: boolean) => void;
};

function stored(key: string) {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}
function store(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// The current page still respects the choice.
	}
}

/**
 * The tabbed panel beside a chat on a wide screen. It holds the live browser
 * when the person docks it and the side chat when one is open.
 */
export function useChatRail({
	desktop,
	sideChat,
	onNewSideChat,
}: {
	desktop: boolean;
	sideChat?: RailSideChat | null;
	onNewSideChat?: () => void;
}): { controls: ChatRailControls | null; panel: ReactNode } {
	const [browserTarget, setBrowserTarget] = useState<HTMLDivElement | null>(
		null,
	);
	const [browserLive, setBrowserLive] = useState(false);
	const [browserDocked, setBrowserDocked] = useState(
		() => stored(DOCK_KEY) === "docked",
	);
	const [open, setOpen] = useState(false);
	const [active, setActive] = useState<Tab>("browser");
	const [width, setWidth] = useState(() => Number(stored(WIDTH_KEY)) || 480);
	const drag = useRef<{ id: number; x: number; width: number } | null>(null);
	const sideShown = Boolean(sideChat?.open);
	// A side chat that opens, or a docked browser that starts, comes forward.
	useEffect(() => {
		if (!sideShown) return;
		setOpen(true);
		setActive("side");
	}, [sideShown]);
	useEffect(() => {
		if (!browserDocked || !browserLive) return;
		setOpen(true);
		setActive("browser");
	}, [browserDocked, browserLive]);
	const dockBrowser = (docked: boolean) => {
		setBrowserDocked(docked);
		store(DOCK_KEY, docked ? "docked" : "floating");
		if (docked) {
			setOpen(true);
			setActive("browser");
		} else if (sideShown) setActive("side");
	};
	if (!desktop) return { controls: null, panel: null };
	const tabs: Tab[] = [
		...(browserDocked ? (["browser"] as const) : []),
		...(sideShown ? (["side"] as const) : []),
	];
	const shown = tabs.includes(active) ? active : tabs[0];
	const controls: ChatRailControls = {
		browserTarget: open && browserDocked ? browserTarget : null,
		browserDocked,
		dockBrowser,
		setBrowserLive,
		open,
		setOpen,
	};
	const resize = (event: PointerEvent) => {
		const start = drag.current;
		if (!start || start.id !== event.pointerId) return;
		setWidth(
			Math.round(
				Math.min(
					Math.max(MIN_WIDTH, start.width + start.x - event.clientX),
					Math.max(MIN_WIDTH, window.innerWidth * 0.6),
				),
			),
		);
	};
	const panel = (
		<aside
			aria-label="Side panel"
			hidden={!open}
			className="relative flex min-h-0 shrink-0 flex-col border-kumo-line border-s"
			style={{ width }}
		>
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label="Resize side panel"
				className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none"
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = { id: event.pointerId, x: event.clientX, width };
				}}
				onPointerMove={resize}
				onLostPointerCapture={() => {
					drag.current = null;
					store(WIDTH_KEY, String(width));
				}}
			/>
			<div className="flex h-11 shrink-0 items-center gap-1 border-kumo-line border-b px-2">
				<div
					role="tablist"
					aria-label="Side panel tabs"
					className="flex min-w-0 items-center gap-1"
				>
					{tabs.map((tab) => (
						<span
							key={tab}
							className={`flex min-w-0 items-center rounded-md ${tab === shown ? "bg-kumo-tint" : ""}`}
						>
							<Button
								role="tab"
								aria-selected={tab === shown}
								size="sm"
								variant="ghost"
								onClick={() => setActive(tab)}
							>
								{tab === "browser" ? (
									<Monitor aria-hidden />
								) : (
									<ChatCircleDots aria-hidden />
								)}
								{tab === "browser" ? "Browser" : "Side chat"}
								{tab === "browser" && browserLive ? (
									<span className="size-2 shrink-0 rounded-full bg-kumo-success" />
								) : null}
							</Button>
							<Button
								aria-label={
									tab === "browser"
										? "Close browser tab"
										: "Close side chat tab"
								}
								size="icon-sm"
								variant="ghost"
								onClick={() =>
									tab === "browser"
										? dockBrowser(false)
										: sideChat?.onOpenChange(false)
								}
							>
								<X aria-hidden />
							</Button>
						</span>
					))}
				</div>
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button aria-label="Add a tab" size="icon-sm" variant="ghost" />
						}
					>
						<Plus aria-hidden />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start">
						<DropdownMenuItem
							disabled={browserDocked}
							onClick={() => dockBrowser(true)}
						>
							<Monitor aria-hidden />
							Browser
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={
								sideShown || !(sideChat ? sideChat.onOpenChange : onNewSideChat)
							}
							onClick={() =>
								sideChat ? sideChat.onOpenChange(true) : onNewSideChat?.()
							}
						>
							<ChatCircleDots aria-hidden />
							Side chat
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<span className="flex-1" />
				<Button
					aria-label="Close side panel"
					size="icon-sm"
					variant="ghost"
					onClick={() => setOpen(false)}
				>
					<X aria-hidden />
				</Button>
			</div>
			<div
				role="tabpanel"
				aria-label="Browser"
				hidden={shown !== "browser"}
				className="relative min-h-0 flex-1"
			>
				<div ref={setBrowserTarget} className="absolute inset-0" />
				{browserLive ? null : (
					<Text
						className="absolute inset-0 grid place-items-center p-6 text-center"
						role="caption"
						tone="secondary"
					>
						No browser is open in this chat. Ask for a page to be opened and it
						shows here.
					</Text>
				)}
			</div>
			{sideChat ? (
				<div
					role="tabpanel"
					aria-label="Side chat"
					hidden={shown !== "side"}
					className="flex min-h-0 flex-1 flex-col"
				>
					{sideChat.body}
				</div>
			) : null}
			{tabs.length === 0 ? (
				<Text
					className="grid flex-1 place-items-center p-6 text-center"
					role="caption"
					tone="secondary"
				>
					Add a browser or a side chat with the plus button.
				</Text>
			) : null}
		</aside>
	);
	return { controls, panel };
}
