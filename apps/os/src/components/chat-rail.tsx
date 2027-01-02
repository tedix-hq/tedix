import { ArrowsInSimple, ArrowsOutSimple, X } from "@phosphor-icons/react";
import {
	type PointerEvent,
	type ReactNode,
	type RefObject,
	lazy,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import { AppLoading } from "@/components/app-loading";
import { Button } from "@/components/kumo/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/kumo/sheet";
import type { CloudBrowserChat } from "@/lib/workspace-cloud-browser";
import { ChatSurfacePicker } from "./chat-surface-picker";
import type { ChatPanel, ChatPanelItems } from "./chat-panel-context";
import { germanCopy } from "@/shared/os-copy-de";
import { useOsLocale } from "@/lib/use-os-locale";
import type { ChatPanelConnections } from "./chat-panel-connections";
import {
	ChatPanelMenuItems,
	ChatPanelTabBody,
	ChatPanelTabButton,
	chatPanelTabKey,
	useChatPanelTabs,
} from "./chat-panel-tabs";
import type { ChatRailControls } from "./chat-reading-context";
import {
	agentTabFloats,
	type MiniPlayerPanel,
	personTabFloats,
} from "./desktop-browser-mini";
import {
	PersonBrowserSlot,
	PersonBrowserTab,
	usePersonBrowserTabs,
} from "./person-browser-tabs";
import {
	type SideChatTab,
	SidePanelBrowser,
	SidePanelTabs,
} from "./side-panel-tabs";

const WorkspaceCloudBrowserApp = lazy(async () => ({
	default: (await import("./workspace-cloud-browser-app"))
		.WorkspaceCloudBrowserApp,
}));

const WIDTH_KEY = "tedix-chat-rail-width";
const DOCK_KEY = "tedix-chat-browser-docked";
const OPEN_KEY = "tedix-chat-rail-open";
const DEFAULT_WIDTH = 480;
export const MIN_WIDTH = 320;
/** Below this a chat beside the panel is too narrow to read. */
export const CHAT_MIN_WIDTH = 280;
/** The most of the window the panel may take beside the chat. */
const MAX_WIDTH_SHARE = 0.6;

export type RailCloudBrowser = CloudBrowserChat;

/** A side chat the rail can show as a tab. */
export type RailSideChat = {
	body: ReactNode;
	request: number;
	tabs: SideChatTab[];
	closed: SideChatTab[];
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

/** Whether the live browser docks in the panel, remembered for every chat. */
export function useBrowserDock() {
	const [browserDocked, setBrowserDocked] = useState(
		() => stored(DOCK_KEY) === "docked",
	);
	return {
		browserDocked,
		/** For this page only. */
		setBrowserDocked,
		saveBrowserDocked: (docked: boolean) => {
			setBrowserDocked(docked);
			store(DOCK_KEY, docked ? "docked" : "floating");
		},
	};
}

/**
 * The tabbed panel beside a chat on a wide screen. It holds the live browser
 * when the person docks it, the side chat when one is open, and the runs, files
 * and changes of the chat the person opens. Where the chat
 * and the panel cannot both fit, the panel covers the chat until it closes. A
 * narrow screen has the panel only for the person's own browser tabs, and opens
 * the cloud browser over the whole screen instead.
 */
export function useChatRail({
	desktop,
	room,
	cloudBrowser,
	sideChat,
	onNewSideChat,
	returnFocus,
	chatKey = null,
	panelConnections,
}: {
	/** The open chat, whose run, file and changes tabs are kept. */
	chatKey?: string | null;
	panelConnections?: ChatPanelConnections;
	desktop: boolean;
	/** Width the chat and this panel share; null until it is measured. */
	room: number | null;
	cloudBrowser?: RailCloudBrowser | null;
	sideChat?: RailSideChat | null;
	onNewSideChat?: () => void;
	/** Takes the focus back when the full-screen browser closes. */
	returnFocus?: RefObject<HTMLElement | null>;
}): {
	controls: ChatRailControls | null;
	sidePanel: { open: boolean; setOpen: (open: boolean) => void } | null;
	miniPanel: MiniPlayerPanel;
	/** Opens the cloud browser over a narrow screen; null where a panel has it. */
	openBrowser: (() => void) | null;
	presentBrowser: (chat: CloudBrowserChat, revision: string) => boolean;
	panel: ReactNode;
	/** The panel lies over the chat. */
	covers: boolean;
	/** Opens tabs beside the chat; null where no panel can. */
	chatPanel: ChatPanel | null;
} {
	useOsLocale();
	const [browserTarget, setBrowserTarget] = useState<HTMLDivElement | null>(
		null,
	);
	const [cloudLive, setBrowserLive] = useState(false);
	const [macLive, setMacLive] = useState(false);
	const [macRecording, setMacRecording] = useState(false);
	const [macTab, setMacTab] = useState<string | null>(null);
	const { browserDocked, setBrowserDocked, saveBrowserDocked } =
		useBrowserDock();
	const [expanded, setExpanded] = useState(false);
	const [open, setOpenState] = useState(() => stored(OPEN_KEY) === "open");
	const setOpen = (next: boolean) => {
		setOpenState(next);
		store(OPEN_KEY, next ? "open" : "closed");
	};
	const browserLive = cloudLive || macLive;
	useEffect(() => {
		if (!desktop || !navigator.userAgent.includes("TedixDesktop/")) return;
		const root = document.documentElement;
		const update = () => {
			const browser = root.getAttribute("data-tedix-desktop-browser");
			setMacLive(browser !== null);
			setMacRecording(browser === "recording");
			setMacTab(root.getAttribute("data-tedix-desktop-browser-tab"));
		};
		update();
		const observer = new MutationObserver(update);
		observer.observe(root, {
			attributeFilter: [
				"data-tedix-desktop-browser",
				"data-tedix-desktop-browser-tab",
			],
		});
		return () => observer.disconnect();
	}, [desktop]);
	useEffect(() => {
		if (macLive && stored(DOCK_KEY) !== "floating") setBrowserDocked(true);
	}, [macLive]);
	const [active, setActive] = useState<"browser" | "side" | "person">(
		"browser",
	);
	const personBrowser = usePersonBrowserTabs();
	const chatTabs = useChatPanelTabs(chatKey);
	const [published, setPublished] = useState<{
		chat: string | null;
		items: ChatPanelItems;
	}>({ chat: null, items: { runs: [], files: [] } });
	useEffect(() => {
		if (personBrowser.selected === null) return;
		setActive("person");
		chatTabs.select(null);
		// Coming back to a chat leaves a panel closed that the person closed.
		if (!personTabFloats(personBrowser.selected)) setOpen(true);
	}, [personBrowser.selected]);
	const [width, setWidth] = useState(
		() => Number(stored(WIDTH_KEY)) || DEFAULT_WIDTH,
	);
	const maxWidth = Math.max(
		MIN_WIDTH,
		Math.min(
			(room ?? Infinity) - CHAT_MIN_WIDTH,
			Math.floor(window.innerWidth * MAX_WIDTH_SHARE),
		),
	);
	const shownWidth = Math.min(width, maxWidth);
	const drag = useRef<{ id: number; x: number; width: number } | null>(null);
	const sideShown = sideChat?.active;
	// A side chat the person asks for comes forward, as does a docked browser
	// that starts. A saved one only has its tab ready.
	const sideRequest = sideChat?.request ?? 0;
	const seenRequest = useRef(0);
	useEffect(() => {
		if (!sideShown) return;
		if (sideRequest !== seenRequest.current) {
			setOpen(true);
			chatTabs.select(null);
		}
		seenRequest.current = sideRequest;
		setActive("side");
	}, [sideShown, sideRequest]);
	useEffect(() => {
		if (!browserDocked || !browserLive) return;
		// A panel the person closed on a tedi's tab leaves it floating.
		if (!cloudLive && agentTabFloats()) return;
		setOpen(true);
		setActive("browser");
		chatTabs.select(null);
	}, [browserDocked, browserLive, cloudLive]);
	useEffect(() => {
		if (macTab === null) return;
		setBrowserDocked(true);
		setOpen(true);
		setActive("browser");
		chatTabs.select(null);
	}, [macTab]);
	const [fullScreenFor, setFullScreenFor] = useState<string | null>(null);
	const browserChat = cloudBrowser
		? `${cloudBrowser.workspaceId}:${cloudBrowser.conversationId}`
		: null;
	const [presented, setPresented] = useState<{
		chat: string;
		revision: string;
	}>();
	const presentation =
		presented?.chat === browserChat ? presented.revision : undefined;
	const hasPanel = desktop || personBrowser.selected !== null;
	// Option-Command-B (Ctrl-Alt-B elsewhere) shows or hides the panel.
	useEffect(() => {
		if (!hasPanel) return;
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
	}, [hasPanel]);
	const dockBrowser = (docked: boolean) => {
		saveBrowserDocked(docked);
		if (docked) {
			setOpen(true);
			setActive("browser");
			chatTabs.select(null);
		} else if (sideShown) setActive("side");
	};
	const presentBrowser = (
		{ workspaceId, conversationId }: CloudBrowserChat,
		revision: string,
	) => {
		if (browserChat !== `${workspaceId}:${conversationId}`) return false;
		setPresented({ chat: browserChat, revision });
		if (desktop) {
			setBrowserDocked(true);
			setOpen(true);
			setActive("browser");
			chatTabs.select(null);
		} else {
			setFullScreenFor(browserChat);
		}
		return true;
	};
	const fullScreenBrowser = cloudBrowser && (
		<Sheet
			side="right"
			open={fullScreenFor === browserChat}
			onOpenChange={(next) => setFullScreenFor(next ? browserChat : null)}
		>
			<SheetContent
				aria-label="Browser"
				className="overflow-hidden pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[max(0px,calc(env(safe-area-inset-bottom)-var(--viewport-tedix-bottom)))] pl-[env(safe-area-inset-left)] sm:max-w-none"
				finalFocus={returnFocus}
				showCloseButton={false}
			>
				<SheetTitle className="sr-only">Browser</SheetTitle>
				<Suspense fallback={<AppLoading className="h-60" />}>
					<WorkspaceCloudBrowserApp
						key={browserChat}
						{...cloudBrowser}
						presentation={presentation}
						onClose={() => setFullScreenFor(null)}
					/>
				</Suspense>
			</SheetContent>
		</Sheet>
	);
	if (!hasPanel) {
		return {
			controls: null,
			sidePanel: null,
			miniPanel: {
				open: false,
				showsPerson: false,
				showPerson: () => {},
				showsAgent: false,
				showAgent: null,
			},
			openBrowser:
				browserChat && !personBrowser.available
					? () => setFullScreenFor(browserChat)
					: null,
			presentBrowser,
			panel: fullScreenBrowser,
			covers: false,
			chatPanel: null,
		};
	}
	const fits = desktop && (room === null || room >= MIN_WIDTH + CHAT_MIN_WIDTH);
	const covers = open && (!fits || expanded);
	// A narrow screen floats the live browser and shows a side chat as a sheet.
	const showsBrowser = desktop && browserDocked;
	const tabs = [
		...(showsBrowser ? (["browser"] as const) : []),
		...(sideChat?.tabs.map((tab) => tab.id) ?? []),
	];
	// Opening a tab leaves "person", and a person tab picked later drops it.
	const tabShown = desktop ? chatTabs.active : undefined;
	const personShown =
		(active === "person" && !tabShown) || !desktop
			? personBrowser.selected
			: null;
	const shown =
		personShown !== null || tabShown
			? undefined
			: active === "browser" && showsBrowser
				? "browser"
				: (sideShown ?? tabs[0]);
	const controls: ChatRailControls = {
		browserTarget: open && browserDocked && !macLive ? browserTarget : null,
		browserDocked,
		// Closing this panel floats the browser, so it is never out of sight.
		browserHidden: false,
		dockBrowser,
		setBrowserLive,
	};
	const resize = (event: PointerEvent) => {
		const start = drag.current;
		if (!start || start.id !== event.pointerId) return;
		setWidth(
			Math.round(
				Math.min(
					Math.max(MIN_WIDTH, start.width + start.x - event.clientX),
					maxWidth,
				),
			),
		);
	};
	const chatPanel: ChatPanel | null =
		desktop && chatKey
			? {
					open: (tab) => {
						if (active === "person") setActive("browser");
						chatTabs.open(tab);
						setOpen(true);
					},
					publish: (items) => setPublished({ chat: chatKey, items }),
				}
			: null;
	const picker = {
		personal: personBrowser.available,
		browser:
			cloudBrowser && !personBrowser.available && !showsBrowser
				? () => dockBrowser(true)
				: undefined,
		sideChat: onNewSideChat,
		panel: chatPanel,
		items: published.chat === chatKey ? published.items : undefined,
		connections: panelConnections,
		pullRequests: personBrowser.pullRequests,
		started: chatKey !== null,
	};
	const panel = (
		<aside
			aria-label={germanCopy("Side panel", "Seitenleiste")}
			hidden={!open}
			className={`${covers ? "absolute inset-0 z-20 bg-kumo-base" : "relative shrink-0 border-s"} flex min-h-0 flex-col border-kumo-line`}
			style={covers ? undefined : { width: shownWidth }}
		>
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label={germanCopy(
					"Resize side panel",
					"Breite der Seitenleiste ändern",
				)}
				className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none select-none after:absolute after:inset-y-0 after:left-1 after:w-px after:-translate-x-1/2 hover:after:bg-kumo-line active:after:bg-kumo-brand"
				hidden={covers}
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.currentTarget.setPointerCapture(event.pointerId);
					drag.current = {
						id: event.pointerId,
						x: event.clientX,
						width: shownWidth,
					};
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
				<SidePanelTabs
					browser={showsBrowser}
					browserLive={browserLive}
					macBrowser={macLive}
					browserRecording={macRecording}
					sideChats={sideChat?.tabs ?? []}
					closedSideChats={sideChat?.closed ?? []}
					shown={shown}
					leadingTabs={personBrowser.tabs.map((tab) => (
						<PersonBrowserTab
							key={tab.key}
							tab={tab}
							active={tab.key === personShown}
							onSelect={() => {
								setActive("person");
								chatTabs.select(null);
							}}
						/>
					))}
					leadingItems={<ChatSurfacePicker key={chatKey} menu {...picker} />}
					customPicker
					onDockBrowser={() => dockBrowser(true)}
					onFloatBrowser={() => dockBrowser(false)}
					onShowBrowser={() => {
						setActive("browser");
						chatTabs.select(null);
					}}
					onNewSideChat={undefined}
					onShowSideChat={(id) => {
						sideChat?.show(id);
						setActive("side");
						chatTabs.select(null);
					}}
					onCloseSideChat={(id) => sideChat?.close(id)}
					trailingTabs={
						desktop
							? chatTabs.tabs.map((tab) => (
									<ChatPanelTabButton
										key={chatPanelTabKey(tab)}
										tab={tab}
										active={tab === tabShown}
										onSelect={() => chatTabs.select(chatPanelTabKey(tab))}
										onClose={() => chatTabs.close(chatPanelTabKey(tab))}
									/>
								))
							: null
					}
					trailingItems={
						chatPanel && published.chat === chatKey ? (
							<ChatPanelMenuItems panel={chatPanel} items={published.items} />
						) : null
					}
				/>
				<span className="flex-1" />
				<Button
					aria-label={
						expanded
							? germanCopy(
									"Restore side panel",
									"Seitenleiste wieder verkleinern",
								)
							: germanCopy("Expand side panel", "Seitenleiste vergrößern")
					}
					hidden={!fits}
					size="icon-sm"
					variant="ghost"
					onClick={() => setExpanded(!expanded)}
				>
					{expanded ? (
						<ArrowsInSimple aria-hidden />
					) : (
						<ArrowsOutSimple aria-hidden />
					)}
				</Button>
				<Button
					aria-label={germanCopy("Close side panel", "Seitenleiste schließen")}
					size="icon-sm"
					variant="ghost"
					onClick={() => setOpen(false)}
				>
					<X aria-hidden />
				</Button>
			</div>
			<SidePanelBrowser
				hidden={shown !== "browser"}
				live={browserLive && !presentation}
				macSlot={macLive && !presentation && open && shown === "browser"}
				idle={
					cloudBrowser ? (
						open && shown === "browser" ? (
							<Suspense fallback={<AppLoading className="h-60" />}>
								<WorkspaceCloudBrowserApp
									key={`${cloudBrowser.workspaceId}:${cloudBrowser.conversationId}`}
									workspaceId={cloudBrowser.workspaceId}
									conversationId={cloudBrowser.conversationId}
									presentation={presentation}
								/>
							</Suspense>
						) : null
					) : undefined
				}
				targetRef={setBrowserTarget}
			/>
			{personShown !== null && open ? (
				<PersonBrowserSlot
					selected={personShown}
					cramped={personBrowser.cramped}
					canFloat={
						!personBrowser.tabs.find((tab) => tab.key === personShown)?.tedi
					}
				/>
			) : null}
			{tabShown &&
			open &&
			tabShown.kind !== "terminal" &&
			tabShown.kind !== "device" ? (
				<ChatPanelTabBody
					key={chatPanelTabKey(tabShown)}
					tab={tabShown}
					items={picker.items}
				/>
			) : null}
			{desktop &&
				chatTabs.tabs.map((tab) =>
					tab.kind === "terminal" || tab.kind === "device" ? (
						<div
							key={chatPanelTabKey(tab)}
							hidden={!open || tab !== tabShown}
							className="min-h-0 flex-1 overflow-auto"
						>
							<ChatPanelTabBody tab={tab} />
						</div>
					) : null,
				)}
			{sideChat?.active ? (
				<div
					role="tabpanel"
					aria-label={germanCopy("Side chat", "Nebenchat")}
					hidden={shown !== sideChat.active}
					className="flex min-h-0 flex-1 flex-col"
				>
					{sideChat.body}
				</div>
			) : null}
			{tabs.length === 0 &&
			personBrowser.tabs.length === 0 &&
			chatTabs.tabs.length === 0 ? (
				<ChatSurfacePicker key={chatKey} visible={open} {...picker} />
			) : null}
		</aside>
	);
	return {
		controls: desktop ? controls : null,
		sidePanel: { open, setOpen },
		miniPanel: {
			open,
			showsPerson: open && personShown !== null,
			showPerson: () => {
				setOpen(true);
				setActive("person");
			},
			showsAgent: macLive && open && shown === "browser",
			showAgent: desktop ? () => dockBrowser(true) : null,
		},
		openBrowser: null,
		presentBrowser,
		panel: desktop ? (
			panel
		) : (
			<>
				{panel}
				{fullScreenBrowser}
			</>
		),
		covers,
		chatPanel,
	};
}
