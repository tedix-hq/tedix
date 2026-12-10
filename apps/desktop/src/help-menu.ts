import type { MenuItemConstructorOptions } from "electron";

export const DOCS_URL = process.env.TEDIX_DOCS_URL ?? "https://docs.tedix.dev";
export const RELEASE_NOTES_URL =
	process.env.TEDIX_RELEASE_NOTES_URL ?? "https://docs.tedix.dev/releases";

/** The Help menu: Get help (the existing flow), the docs and release notes. */
export function helpMenu(
	getHelp: () => void,
	openExternal: (url: string) => void,
): MenuItemConstructorOptions {
	return {
		role: "help",
		label: "Help",
		submenu: [
			{ label: "Get help…", click: () => getHelp() },
			{ type: "separator" },
			{ label: "Tedix Docs", click: () => openExternal(DOCS_URL) },
			{
				label: "Release Notes",
				click: () => openExternal(RELEASE_NOTES_URL),
			},
		],
	};
}
