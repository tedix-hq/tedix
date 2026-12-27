import {
	ChatCircleDots,
	Monitor,
	PictureInPicture,
	Plus,
	X,
} from "@phosphor-icons/react";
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
import { WorkspaceAppRenderer } from "./workspace-app-renderer";
import { WORKSPACE_CLOUD_BROWSER_ENTRY } from "./workspace-cloud-browser-app";
import type { ChatRailControls } from "./chat-reading-context";
import {
	PersonBrowserMenu,
	PersonBrowserSlot,
	PersonBrowserTab,
	usePersonBrowserTabs,
} from "./person-browser-tabs";

const WIDTH_KEY = "tedix-chat-rail-width";
const DOCK_KEY = "tedix-chat-browser-docked";
const OPEN_KEY = "tedix-chat-rail-open";
const DEFAULT_WIDTH = 480;
const MIN_WIDTH = 360;

type SideTab = { id: string; title?: string | null };

export type RailCloudBrowser = { workspaceId: string; conversationId: string };

/** A side chat the rail can show as a tab. */
export type RailSideChat = {
	body: ReactNode;
	request: number;
	tabs: SideTab[];
	closed: SideTab[];
	active?: string;
	show: (id: string) => void;
	close: (id: string) => void;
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
	cloudBrowser,
	sideChat,
	onNewSideChat,
}: {
	desktop: boolean;
	cloudBrowser?: RailCloudBrowser | null;
	sideChat?: RailSideChat | null;
	onNewSideChat?: () => void;
}): { controls: ChatRailControls | null; panel: ReactNode } {
	const [browserTarget, setBrowserTarget] = useState<HTMLDivElement | null>(
		null,
	);
	const [cloudLive, setBrowserLive] = useState(false);
	const [macLive, setMacLive] = useState(false);
	const [browserDocked, setBrowserDocked] = useState(
		() => stored(DOCK_KEY) === "docked",
	);
	const [open, setOpenState] = useState(() => stored(OPEN_KEY) === "open");
	const setOpen = (next: boolean) => {
		setOpenState(next);
		store(OPEN_KEY, next ? "open" : "closed");
	};
	const browserLive = cloudLive || macLive;
	useEffect(() => {
		if (!desktop || !navigator.userAgent.includes("TedixDesktop/")) return;
		const root = document.documentElement;
		const update = () =>
			setMacLive(root.hasAttribute("data-tedix-desktop-browser"));
		update();
		const observer = new MutationObserver(update);
		observer.observe(root, { attributeFilter: ["data-tedix-desktop-browser"] });
		return () => observer.disconnect();
	}, [desktop]);
	useEffect(() => {
		if (macLive && stored(DOCK_KEY) !== "floating") setBrowserDocked(true);
	}, [macLive]);
	const [active, setActive] = useState<"browser" | "side" | "person">(
		"browser",
	);
	const personBrowser = usePersonBrowserTabs();
	useEffect(() => {
		if (personBrowser.selected === null) return;
		setOpen(true);
		setActive("person");
	}, [personBrowser.selected]);
	const [width, setWidth] = useState(
		() => Number(stored(WIDTH_KEY)) || DEFAULT_WIDTH,
	);
	const drag = useRef<{ id: number; x: number; width: number } | null>(null);
	const sideShown = sideChat?.active;
	// A side chat that opens, or a docked browser that starts, comes forward.
	useEffect(() => {
		if (!sideShown) return;
		setOpen(true);
		setActive("side");
	}, [sideShown, sideChat?.request]);
	useEffect(() => {
		if (!browserDocked || !browserLive) return;
		setOpen(true);
		setActive("browser");
	}, [browserDocked, browserLive]);
	// Option-Command-B (Ctrl-Alt-B elsewhere) shows or hides the panel.
	useEffect(() => {
		if (!desktop) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				!(event.metaKey || event.ctrlKey) ||
				!event.altKey ||
				event.shiftKey ||
				event.code !== "KeyB"
			)
				return;
			event.preventDefault();
			setOpenState((current) => {
				store(OPEN_KEY, current ? "closed" : "open");
				return !current;
			});
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [desktop]);
	const dockBrowser = (docked: boolean) => {
		setBrowserDocked(docked);
		store(DOCK_KEY, docked ? "docked" : "floating");
		if (docked) {
			setOpen(true);
			setActive("browser");
		} else if (sideShown) setActive("side");
	};
	if (!desktop) return { controls: null, panel: null };
	const tabs = [
		...(browserDocked ? (["browser"] as const) : []),
		...(sideChat?.tabs.map((tab) => tab.id) ?? []),
	];
	const personShown = active === "person" ? personBrowser.selected : null;
	const shown =
		personShown !== null
			? undefined
			: active === "browser" && browserDocked
				? "browser"
				: (sideShown ?? tabs[0]);
	const controls: ChatRailControls = {
		browserTarget: open && browserDocked && !macLive ? browserTarget : null,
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
	const addBrowser = () => dockBrowser(true);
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
				onDoubleClick={() => {
					setWidth(DEFAULT_WIDTH);
					store(WIDTH_KEY, String(DEFAULT_WIDTH));
				}}
			/>
			<div className="flex h-11 shrink-0 items-center gap-1 border-kumo-line border-b px-2">
				<div
					role="tablist"
					aria-label="Side panel tabs"
					className="flex min-w-0 items-center gap-1 overflow-x-auto"
				>
					{personBrowser.tabs.map((tab) => (
						<PersonBrowserTab
							key={tab.key}
							tab={tab}
							active={tab.key === personShown}
							onSelect={() => setActive("person")}
						/>
					))}
					{tabs.map((tab) => (
						<span
							key={tab}
							className={`flex shrink-0 items-center rounded-md ${tab === shown ? "bg-kumo-tint" : ""}`}
						>
							<Button
								role="tab"
								aria-selected={tab === shown}
								size="sm"
								variant="ghost"
								className="min-w-0"
								onClick={() => {
									if (tab !== "browser") sideChat?.show(tab);
									setActive(tab === "browser" ? "browser" : "side");
								}}
							>
								{tab === "browser" ? (
									<Monitor aria-hidden />
								) : (
									<ChatCircleDots aria-hidden />
								)}
								<span className="max-w-32 truncate">
									{tab === "browser"
										? "Browser"
										: sideChat?.tabs.find((item) => item.id === tab)?.title ||
											"Side chat"}
								</span>
								{tab === "browser" && browserLive ? (
									<span className="size-2 shrink-0 rounded-full bg-kumo-success" />
								) : null}
							</Button>
							<Button
								aria-label={
									tab === "browser"
										? macLive
											? "Float browser over chat"
											: "Close browser tab"
										: "Close side chat tab"
								}
								size="icon-sm"
								variant="ghost"
								onClick={() =>
									tab === "browser" ? dockBrowser(false) : sideChat?.close(tab)
								}
							>
								{tab === "browser" && macLive ? (
									<PictureInPicture aria-hidden />
								) : (
									<X aria-hidden />
								)}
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
						{personBrowser.available || !cloudBrowser ? (
							<PersonBrowserMenu available={personBrowser.available} />
						) : null}
						{!browserDocked &&
						(browserLive || (cloudBrowser && !personBrowser.available)) ? (
							<DropdownMenuItem onClick={addBrowser}>
								<Monitor aria-hidden />
								{browserLive ? "Dock Tedi browser" : "Browser"}
							</DropdownMenuItem>
						) : null}
						<DropdownMenuItem disabled={!onNewSideChat} onClick={onNewSideChat}>
							<ChatCircleDots aria-hidden />
							Side chat
						</DropdownMenuItem>
						{sideChat?.closed.map((tab) => (
							<DropdownMenuItem
								key={tab.id}
								onClick={() => sideChat.show(tab.id)}
							>
								Reopen {tab.title || "Side chat"}
							</DropdownMenuItem>
						))}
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
				<div
					ref={setBrowserTarget}
					className={
						browserLive
							? "absolute inset-0"
							: "pointer-events-none absolute inset-0"
					}
					data-tedix-desktop-browser-slot={
						macLive && open && shown === "browser" ? "" : undefined
					}
				/>
				{browserLive ? null : cloudBrowser ? (
					open && shown === "browser" ? (
						<WorkspaceAppRenderer
							key={`${cloudBrowser.workspaceId}:${cloudBrowser.conversationId}`}
							workspaceId={cloudBrowser.workspaceId}
							manifest={{
								entry: WORKSPACE_CLOUD_BROWSER_ENTRY,
								capabilities: [],
								config: { conversationId: cloudBrowser.conversationId },
							}}
						/>
					) : null
				) : (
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
			{personShown !== null && open ? (
				<PersonBrowserSlot selected={personShown} />
			) : null}
			{sideChat?.active ? (
				<div
					role="tabpanel"
					aria-label="Side chat"
					hidden={shown !== sideChat.active}
					className="flex min-h-0 flex-1 flex-col"
				>
					{sideChat.body}
				</div>
			) : null}
			{tabs.length === 0 && personBrowser.tabs.length === 0 ? (
				<div className="grid flex-1 place-content-center justify-items-center gap-3 p-6 text-center">
					<Text role="caption" tone="secondary">
						Watch the browser while it works, or ask something on the side
						without interrupting this chat.
					</Text>
					<div className="flex gap-2">
						{cloudBrowser && !personBrowser.available ? (
							<Button size="sm" variant="secondary" onClick={addBrowser}>
								<Monitor aria-hidden />
								Browser
							</Button>
						) : null}
						<Button
							disabled={!onNewSideChat}
							size="sm"
							variant="secondary"
							onClick={onNewSideChat}
						>
							<ChatCircleDots aria-hidden />
							Side chat
						</Button>
					</div>
				</div>
			) : null}
		</aside>
	);
	return { controls, panel };
}
