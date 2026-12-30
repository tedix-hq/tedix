import { useEffect, useEffectEvent, useState } from "react";
import type {
	CanvasMobilePane,
	CanvasSearch,
	CanvasWorkpieceSelection,
	SidePanelView,
} from "@/lib/canvas-search";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { CloudBrowserChat } from "@/lib/workspace-cloud-browser";
import type { canvasColumnView } from "./canvas-layout-state";
import { useBrowserDock } from "./chat-rail";
import type { ChatRailControls } from "./chat-reading-context";
import { personTabFloats } from "./desktop-browser-mini";
import { usePersonBrowserTabs } from "./person-browser-tabs";
import { useWorkspaceSideChat } from "./use-workspace-side-chat";

/** Which of the live browser and the side chats have a tab in the side panel. */
export function useCanvasPanelTabs({
	workspaceId,
	activeConversationId,
	conversations,
}: {
	workspaceId: string | null;
	activeConversationId: string | null;
	conversations: readonly ConversationSummary[];
}) {
	const { browserDocked, saveBrowserDocked } = useBrowserDock();
	const [browserLive, setBrowserLive] = useState(false);
	const [browserTarget, setBrowserTarget] = useState<HTMLDivElement | null>(
		null,
	);
	// Docking is remembered everywhere; the tab is there once this workspace
	// has had a browser, or the person added it.
	const [browserTabIn, setBrowserTabIn] = useState<string | null>(null);
	const side = useWorkspaceSideChat({
		workspaceId,
		conversationId: activeConversationId,
		conversations,
	});
	const personBrowser = usePersonBrowserTabs();
	const panelTabs: SidePanelView[] = [];
	if (browserDocked && workspaceId !== null && browserTabIn === workspaceId)
		panelTabs.push("browser");
	if (side.session) panelTabs.push("side");
	if (personBrowser.selected !== null) panelTabs.push("person-browser");
	return {
		browserDocked,
		saveBrowserDocked,
		browserLive,
		setBrowserLive,
		browserTarget,
		setBrowserTarget,
		setBrowserTabIn,
		side,
		personBrowser,
		panelTabs,
	};
}

/** Opening, closing and showing the Browser and side chat tabs. */
export function useCanvasPanelViews({
	workspaceId,
	cloudBrowser,
	narrow,
	canvasSearch,
	writeCanvasSearch,
	setMobilePane,
	selectedDoc,
	canvasView,
	stageOpen,
	itemOpening,
	showPane,
	tabs,
}: {
	workspaceId: string | null;
	cloudBrowser: CloudBrowserChat | null;
	narrow: boolean;
	canvasSearch: CanvasSearch;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	setMobilePane: (pane: CanvasMobilePane) => void;
	selectedDoc: CanvasWorkpieceSelection | null;
	canvasView: ReturnType<typeof canvasColumnView>;
	stageOpen: boolean;
	/** The link names a file or app that has not loaded yet. */
	itemOpening: boolean;
	showPane: (pane: CanvasMobilePane) => void;
	tabs: ReturnType<typeof useCanvasPanelTabs>;
}) {
	const {
		browserDocked,
		saveBrowserDocked,
		browserLive,
		setBrowserLive,
		browserTarget,
		setBrowserTarget,
		setBrowserTabIn,
		side,
		personBrowser,
		panelTabs,
	} = tabs;
	const [presented, setPresented] = useState<
		CloudBrowserChat & { revision: string }
	>();
	const presentation =
		presented?.workspaceId === cloudBrowser?.workspaceId &&
		presented?.conversationId === cloudBrowser?.conversationId
			? presented?.revision
			: undefined;
	const presentBrowser = (chat: CloudBrowserChat, revision: string) => {
		if (
			chat.workspaceId !== cloudBrowser?.workspaceId ||
			chat.conversationId !== cloudBrowser.conversationId
		)
			return false;
		setPresented({ ...chat, revision });
		dockBrowser(true);
		return true;
	};

	/** The tab that closed was in front: the open item or the other tab follows. */
	const leaveView = (view: SidePanelView) => {
		if (canvasView !== view && canvasSearch.pane !== view) return;
		const other = panelTabs.find(
			(tab) => tab !== view && (!narrow || tab === "person-browser"),
		);
		if (selectedDoc) showPane("workpiece");
		else if (other) showPane(other);
		else {
			setMobilePane("chat");
			writeCanvasSearch({ ...canvasSearch, pane: undefined });
		}
	};
	const dockBrowser = (docked: boolean) => {
		saveBrowserDocked(docked);
		if (docked) {
			setBrowserTabIn(workspaceId);
			showPane("browser");
		} else {
			setBrowserTabIn(null);
			leaveView("browser");
		}
	};
	const closeSideChat = (id: string) => {
		side.close(id);
		if (side.tabs.length === 1) leaveView("side");
	};
	const closePanelView = (view: SidePanelView) => {
		if (view === "browser") dockBrowser(false);
		else if (view === "side" && side.session) closeSideChat(side.session.id);
		else if (view === "person-browser") leaveView(view);
	};

	const onPersonBrowserChange = useEffectEvent((selected: number | null) => {
		if (selected === null) leaveView("person-browser");
		// Coming back to a chat leaves a panel closed that the person closed.
		else if (canvasView !== "person-browser" && !personTabFloats(selected))
			showPane("person-browser");
	});
	useEffect(() => {
		if (personBrowser.available) onPersonBrowserChange(personBrowser.selected);
	}, [personBrowser.available, personBrowser.selected]);

	// A docked browser that starts opens a closed panel. Beside something the
	// person has open it only adds its tab.
	const onBrowserStart = useEffectEvent(() => {
		setBrowserTabIn(workspaceId);
		if (!stageOpen && !itemOpening) showPane("browser");
	});
	useEffect(() => {
		if (browserDocked && browserLive && !narrow) onBrowserStart();
	}, [browserDocked, browserLive, narrow]);
	const onSideChatOpen = useEffectEvent(() => showPane("side"));
	// Saved side chats only add their tabs; one the person asks for comes forward.
	useEffect(() => {
		if (side.open && !narrow) onSideChatOpen();
	}, [side.open, side.request, narrow]);

	const rail: ChatRailControls | null = narrow
		? null
		: {
				browserTarget: browserDocked ? browserTarget : null,
				browserDocked,
				browserHidden: browserDocked && !stageOpen,
				dockBrowser,
				setBrowserLive,
			};
	return {
		rail,
		cloudBrowser,
		presentation,
		presentBrowser,
		closePanelView,
		closeSideChat,
		side,
		personBrowser,
		browserLive,
		setBrowserTarget,
	};
}
