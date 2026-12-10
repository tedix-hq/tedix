import type { MenuItemConstructorOptions } from "electron";
import { isDesktopOauthHandoff, isOsPage } from "./navigation";

export const OPEN_IN_BROWSER_ID = "open-in-browser";
export const COPY_PAGE_LINK_ID = "copy-page-link";

/**
 * The current page's address when it works in any browser: a hosted Tedix OS
 * page. Local pages (localhost, setup, settings) only work on this Mac, and a
 * sign-in handoff address carries a one-time code, so neither gets a link.
 */
export function shareablePageUrl(url: string | undefined): string | undefined {
	if (!url || !isOsPage(url) || isDesktopOauthHandoff(url, url)) return;
	return url;
}

/** The View menu items that continue or share the current page elsewhere. */
export function pageLinkItems(
	currentUrl: () => string | undefined,
	openExternal: (url: string) => void,
	copyText: (text: string) => void,
): MenuItemConstructorOptions[] {
	const run = (act: (url: string) => void) => () => {
		const url = shareablePageUrl(currentUrl());
		if (url) act(url);
	};
	const enabled = shareablePageUrl(currentUrl()) !== undefined;
	return [
		{
			id: OPEN_IN_BROWSER_ID,
			label: "Open in Browser",
			enabled,
			click: run(openExternal),
		},
		{
			id: COPY_PAGE_LINK_ID,
			label: "Copy Page Link",
			enabled,
			click: run(copyText),
		},
	];
}
