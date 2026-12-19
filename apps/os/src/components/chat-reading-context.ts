import { createContext, type RefObject, useContext } from "react";

export const DETAILS_DESKTOP = "(min-width: 960px)";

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
} | null>(null);

export function useChatReadingMode() {
	return useContext(ChatReadingContext) !== null;
}
