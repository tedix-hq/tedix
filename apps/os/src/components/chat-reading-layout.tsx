import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";
import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useMediaQuery } from "@/lib/use-media-query";
import {
	CHAT_MIN_WIDTH,
	MIN_WIDTH as RAIL_MIN_WIDTH,
	type RailCloudBrowser,
	type RailSideChat,
	useChatRail,
} from "./chat-rail";
import { type ChatPanel, ChatPanelContext } from "./chat-panel-context";
import { ChatOutputLinkContext } from "./chat-markdown-links";
import { MiniPlayerPanelContext } from "./desktop-browser-mini";
import {
	ChatRailContext,
	ChatReadingContext,
	type ChatSideChatList,
	DETAILS_DESKTOP,
} from "./chat-reading-context";

const WIDTH_KEY = "tedix-chat-reading-width";
const DETAILS_KEY = "tedix-chat-details-open";
/** The w-72 of the details panel. */
const DETAILS_WIDTH = 288;

export function ChatReadingLayout({
	children,
	desktopSidebarOpen,
	onResumeSideChat,
	cloudBrowser,
	sideChat,
	onNewSideChat,
	sideChats,
	chatKey,
}: {
	/** The open chat, whose tabs beside it are kept across reloads. */
	chatKey?: string | null;
	children: ReactNode;
	desktopSidebarOpen: boolean;
	onResumeSideChat?: () => void;
	cloudBrowser?: RailCloudBrowser | null;
	sideChat?: RailSideChat | null;
	onNewSideChat?: () => void;
	sideChats?: ChatSideChatList;
}) {
	const [findOpen, setFindOpen] = useState(false);
	const [detailsTarget, setDetailsTarget] = useState<HTMLDivElement | null>(
		null,
	);
	const [mobileDetails, setMobileDetails] = useState(false);
	const detailsDesktop = useMediaQuery(DETAILS_DESKTOP);
	const detailsTrigger = useRef<HTMLButtonElement>(null);
	const [desktopDetails, setDesktopDetails] = useState(() => {
		try {
			return localStorage.getItem(DETAILS_KEY) === "open";
		} catch {
			return false;
		}
	});
	const [wide, setWide] = useState(() => {
		try {
			return localStorage.getItem(WIDTH_KEY) === "wide";
		} catch {
			return false;
		}
	});
	const frame = useRef<HTMLDivElement>(null);
	const area = useRef<HTMLDivElement>(null);
	const [room, setRoom] = useState<number | null>(null);
	useLayoutEffect(() => {
		const node = area.current;
		if (!node || !frame.current || typeof ResizeObserver === "undefined")
			return;
		const measure = () => {
			// Hidden behind the chat list on a phone: keep the last answer.
			if (!node.clientWidth) return;
			const details = detailsTarget?.firstElementChild?.clientWidth ?? 0;
			setRoom(node.clientWidth - details);
		};
		measure();
		// The chat resizes when the details open or close beside it.
		const sizes = new ResizeObserver(measure);
		sizes.observe(node);
		sizes.observe(frame.current);
		return () => sizes.disconnect();
	}, [detailsTarget]);
	/** Without this the panel would cover the chat while the details are open. */
	const makeRoom = () => {
		if (!detailsDesktop) setMobileDetails(false);
		else if (
			(area.current?.clientWidth ?? 0) <
			DETAILS_WIDTH + RAIL_MIN_WIDTH + CHAT_MIN_WIDTH
		)
			setDesktopDetails(false);
	};
	const rail = useChatRail({
		desktop: detailsDesktop,
		room,
		cloudBrowser,
		sideChat,
		onNewSideChat,
		returnFocus: detailsTrigger,
		chatKey,
	});
	const chatPanel: ChatPanel | null = rail.chatPanel && {
		...rail.chatPanel,
		open: (tab) => {
			makeRoom();
			rail.chatPanel?.open(tab);
		},
	};
	/** A file linked in a reply opens beside the chat too. */
	const outputLinks = chatPanel
		? {
				openOutput: (id: string) =>
					chatPanel.open({ kind: "file", id, title: "File" }),
			}
		: {};
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const root = frame.current;
			if (
				!root?.getClientRects().length ||
				!document.querySelector("[data-chat-find-trigger]") ||
				document.querySelector(
					'[role="dialog"][aria-modal="true"], [role="alertdialog"]',
				) ||
				event.defaultPrevented ||
				isImeComposingKey(event) ||
				!(event.metaKey || event.ctrlKey) ||
				event.altKey ||
				event.shiftKey ||
				event.key.toLowerCase() !== "f"
			)
				return;
			event.preventDefault();
			setFindOpen(true);
			root.querySelector<HTMLInputElement>("[data-chat-find-input]")?.focus();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
	return (
		<ChatReadingContext.Provider
			value={{
				findOpen,
				setFindOpen,
				wide,
				setWide: (next) => {
					setWide(next);
					try {
						localStorage.setItem(WIDTH_KEY, next ? "wide" : "standard");
					} catch {
						// The current page still respects the choice.
					}
				},
				desktopSidebarOpen,
				detailsOpen: detailsDesktop ? desktopDetails : mobileDetails,
				setDetailsOpen: (open) => {
					if (!detailsDesktop) {
						setMobileDetails(open);
						return;
					}
					setDesktopDetails(open);
					try {
						localStorage.setItem(DETAILS_KEY, open ? "open" : "closed");
					} catch {
						// The current page still respects the choice.
					}
				},
				detailsTarget,
				detailsTrigger,
				onResumeSideChat,
				sideChats: sideChats && {
					...sideChats,
					show: (id) => {
						makeRoom();
						sideChats.show(id);
					},
					onNew:
						sideChats.onNew &&
						(() => {
							makeRoom();
							sideChats.onNew?.();
						}),
				},
				sidePanel: rail.sidePanel,
				openBrowser: rail.openBrowser,
			}}
		>
			<ChatPanelContext.Provider value={chatPanel}>
				<ChatOutputLinkContext.Provider value={outputLinks}>
					<ChatRailContext.Provider value={rail.controls}>
						<div
							ref={area}
							className="relative flex min-h-0 min-w-0 flex-1"
							data-chat-escape-layer={
								findOpen ||
								rail.sidePanel?.open ||
								(detailsDesktop ? desktopDetails : mobileDetails)
									? ""
									: undefined
							}
						>
							<div
								ref={frame}
								inert={rail.covers}
								data-chat-width={wide ? "wide" : "standard"}
								className="flex min-h-0 min-w-0 flex-1 flex-col"
							>
								<MiniPlayerPanelContext.Provider value={rail.miniPanel}>
									{children}
								</MiniPlayerPanelContext.Provider>
							</div>
							<div
								ref={setDetailsTarget}
								inert={rail.covers}
								className="contents"
							/>
							{rail.panel}
						</div>
					</ChatRailContext.Provider>
				</ChatOutputLinkContext.Provider>
			</ChatPanelContext.Provider>
		</ChatReadingContext.Provider>
	);
}
