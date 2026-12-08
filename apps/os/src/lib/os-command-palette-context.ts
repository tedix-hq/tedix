import { createContext, useContext } from "react";

/**
 * Opens the shell's ⌘K search from any page inside it, such as the search
 * field on Home. Null outside the shell.
 */
export const OsCommandPaletteContext = createContext<(() => void) | null>(null);

export function useOpenCommandPalette(): (() => void) | null {
	return useContext(OsCommandPaletteContext);
}
