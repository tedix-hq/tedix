import { createContext, type RefObject, useContext } from "react";
import type { CloudBrowserChat } from "@/lib/workspace-cloud-browser";

export const DETAILS_DESKTOP = "(min-width: 960px)";

/** What a chat's content can ask of the side panel next to it. */
export type ChatRailControls = {
	/** Where a docked browser renders; null while it floats over the chat. */
	browserTarget: HTMLDivElement | null;
	browserDocked: boolean;
	/** Docked, but the panel that holds it is closed. */
	browserHidden: boolean;
	/** Docking also brings the browser forward. */
	dockBrowser: (docked: boolean) => void;
	setBrowserLive: (live: boolean) => void;
};

/** The side chats of the open chat, for its details panel. */
export type ChatSideChatList = {
	items: readonly { id: string; title?: string | null; running: boolean }[];
	show: (id: string) => void;
	/** Absent when no side chat can start now. */
	onNew?: () => void;
};

/** Null on a narrow screen, where the browser floats and a side chat is a sheet. */
export const ChatRailContext = createContext<ChatRailControls | null>(null);

/** Bring the matching chat's Browser tab forward, with no page credentials. */
export const ChatBrowserPanelContext = createContext<
	((chat: CloudBrowserChat, revision: string) => boolean) | null
>(null);

export const ChatReadingContext = createContext<{
	findOpen: boolean;
	setFindOpen: (open: boolean) => void;
	wide: boolean;
	setWide: (wide: boolean) => void;
	desktopSidebarOpen: boolean;
	detailsOpen: boolean;
	setDetailsOpen: (open: boolean) => void;
	detailsTarget: HTMLDivElement | null;
	detailsTrigger: RefObject<HTMLButtonElement | null>;
	onResumeSideChat?: () => void;
	sideChats?: ChatSideChatList;
	/** On a narrow screen only while the person has a browser tab open. */
	sidePanel: { open: boolean; setOpen: (open: boolean) => void } | null;
	/** Opens the cloud browser full screen; null where the side panel has it. */
	openBrowser: (() => void) | null;
} | null>(null);

export function useChatReadingMode() {
	return useContext(ChatReadingContext) !== null;
}
