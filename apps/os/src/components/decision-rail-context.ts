import { createContext, useContext } from "react";

export const RAIL_SECTIONS = [
	"why",
	"source",
	"feedback",
	"style",
	"details",
] as const;

export type DecisionRailSurface = "deck" | "feed";

export const DecisionRailContext = createContext<{
	target: HTMLDivElement | null;
	openSection: (id?: string) => void;
	openedBefore: (id: string) => boolean;
	open: boolean;
	phone: boolean;
	toggle: () => void;
	activeSection?: string;
	railId: string;
	surface: DecisionRailSurface;
} | null>(null);

export function useDecisionRailPhone() {
	return Boolean(useContext(DecisionRailContext)?.phone);
}
