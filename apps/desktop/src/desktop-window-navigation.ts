import { shell } from "electron";
import { osOrigin, tell, windowState } from "./desktop-window-state";
import { log } from "./log";
import {
	isDesktopOauthHandoff,
	isOsHost,
	isOsPage,
	mainPageAllowed,
} from "./navigation";

/** The address of a Tedix OS page in the organization open now. */
export function osPageUrl(path: string): string {
	const current = windowState.os
		? URL.parse(windowState.os.webContents.getURL())
		: undefined;
	const origin =
		current && isOsHost(current.host) ? current.origin : osOrigin();
	return `${origin}${path}`;
}

/** Sign-in pages that refuse to work inside an app window. */
function refusesAppWindows(url: string): boolean {
	const host = URL.parse(url)?.hostname;
	return host === "accounts.google.com" || host === "appleid.apple.com";
}

export function createWindowNavigation({
	openAppLink,
	signIn,
}: {
	openAppLink: (link: string | undefined) => void;
	signIn: () => Promise<void>;
}) {
	function leaveOsForBrowser(event: Electron.Event, url: string): void {
		if (mainPageAllowed(url)) return;
		event.preventDefault();
		if (url.startsWith("tedix:")) openAppLink(url);
		else if (refusesAppWindows(url)) void signIn();
		else if (/^https?:/.test(url)) void shell.openExternal(url);
	}

	function configureOsNavigation(contents: Electron.WebContents): void {
		contents.setUserAgent(`${contents.getUserAgent()} TedixDesktopOAuth/1`);
		contents.on("will-navigate", (event, url) => {
			if (isDesktopOauthHandoff(url, contents.getURL())) {
				event.preventDefault();
				void shell.openExternal(url).then(
					() => log("provider consent: opened the default browser"),
					() => {
						log("provider consent: could not open the default browser");
						void tell(
							"Could not open your browser",
							"Try reconnecting the account again.",
						);
					},
				);
				return;
			}
			leaveOsForBrowser(event, url);
		});
		contents.on("will-redirect", leaveOsForBrowser);
	}

	/** Editors and other sites belong in the browser, outside the OS view. */
	function configureWindowOpen(contents: Electron.WebContents): void {
		contents.setWindowOpenHandler(({ url }) => {
			if (url.startsWith("tedix:")) openAppLink(url);
			else if (refusesAppWindows(url)) void signIn();
			else if (isOsPage(url)) void contents.loadURL(url);
			else if (/^https?:/.test(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
	}

	return { configureOsNavigation, configureWindowOpen };
}
