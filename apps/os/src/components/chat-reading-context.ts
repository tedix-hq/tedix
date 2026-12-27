import { createContext, type RefObject, useContext } from "react";

export const DETAILS_DESKTOP = "(min-width: 960px)";

/** What a chat's content can ask of the side panel next to it. */
export type ChatRailControls = {
	/** Where a docked browser renders; null while it floats over the chat. */
	browserTarget: HTMLDivElement | null;
	browserDocked: boolean;
	dockBrowser: (docked: boolean) => void;
	setBrowserLive: (live: boolean) => void;
	open: boolean;
	setOpen: (open: boolean) => void;
};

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
	/** Absent on a narrow screen, where the browser floats and a side chat is a sheet. */
	rail: ChatRailControls | null;
} | null>(null);

export function useChatReadingMode() {
	return useContext(ChatReadingContext) !== null;
}
