import { createContext, useContext } from "react";

/**
 * Opens the shell's ⌘K search from any page inside it, such as the search
 * field on Home. Null outside the shell.
 */
type OpenCommandPalette = (trigger?: HTMLElement) => void;

export const OsCommandPaletteContext = createContext<OpenCommandPalette | null>(
	null,
);

export function useOpenCommandPalette(): OpenCommandPalette | null {
	return useContext(OsCommandPaletteContext);
}
