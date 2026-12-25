import { createContext } from "react";

/** The Work page owns the toolbar; the configured Decisions app owns its filters. */
export const DecisionToolbarSlots = createContext<{
	search: HTMLDivElement | null;
	filters: HTMLDivElement | null;
} | null>(null);
