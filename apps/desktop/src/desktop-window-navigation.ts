import { homedir } from "node:os";
import { Menu, shell } from "electron";
import { desktopName } from "./channel";
import { recentChats } from "./recent-chats";
import { isSignInFinish } from "./desktop-sign-in-state";
import { osOrigin, tell, windowState } from "./desktop-window-state";
import { log } from "./log";
import {
	chatReturnPage,
	isChatPopOut,
	isSessionHandoff,
	isSpeakerWindow,
	isDesktopOauthHandoff,
	isOsHost,
	isOsPage,
	mainPageAllowed,
} from "./navigation";
import { saveBeforeClose } from "./save-open-files";

/** The address of a Tedix OS page in the organization open now. */
export function osPageUrl(path: string): string {
	const current = windowState.os
		? URL.parse(windowState.os.webContents.getURL())
		: undefined;
	const origin =
		current && isOsHost(current.host) ? current.origin : osOrigin();
	return `${origin}${path}`;
}

/** Tells the page that a chat can have its own window and come back from it. */
export const CHAT_WINDOW_MARKS = "TedixPopOut/1 TedixBringBack/1";

/** One chat in its own window, in the same session as the page it left. */
export function allowChatWindow() {
	return {
		action: "allow" as const,
		overrideBrowserWindowOptions: {
			width: 560,
			height: 760,
			minWidth: 400,
			minHeight: 480,
			title: desktopName,
			autoHideMenuBar: true,
		},
	};
}

/** The speaker's notes, filled in by the page that is presenting. */
export function allowSpeakerWindow() {
	return {
		action: "allow" as const,
		overrideBrowserWindowOptions: {
			width: 960,
			height: 720,
			minWidth: 480,
			minHeight: 360,
			title: desktopName,
			autoHideMenuBar: true,
		},
	};
}

/** The speaker window shows only what its opener writes; it goes nowhere. */
export function lockSpeakerWindow(contents: Electron.WebContents): void {
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.on("will-redirect", (event) => event.preventDefault());
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

/** Sign-in pages that refuse to work inside an app window. */
function refusesAppWindows(url: string): boolean {
	const host = URL.parse(url)?.hostname;
	return host === "accounts.google.com" || host === "appleid.apple.com";
}

export function createWindowNavigation({
	openAppLink,
	signIn,
	updateDock,
	showChat,
}: {
	openAppLink: (link: string | undefined) => void;
	signIn: () => Promise<void>;
	updateDock: () => void;
	showChat: (page: string) => void;
}) {
	function leaveOsForBrowser(event: Electron.Event, url: string): void {
		if (isSignInFinish(url)) {
			log("page: sign-in step refused, not opened by this app");
			return event.preventDefault();
		}
		if (mainPageAllowed(url)) return;
		event.preventDefault();
		if (url.startsWith("tedix:")) openAppLink(url);
		else if (refusesAppWindows(url)) void signIn();
		else if (/^https?:/.test(url)) void shell.openExternal(url);
	}

	let choosing = false;
	async function chooseRecent(contents: Electron.WebContents, page: string) {
		const owner = windowState.mainWindow;
		if (
			!owner ||
			choosing ||
			!isOsPage(page) ||
			contents !== windowState.os?.webContents
		)
			return;
		const frame = contents.mainFrame;
		const current = () =>
			!owner.isDestroyed() &&
			!contents.isDestroyed() &&
			contents === windowState.os?.webContents &&
			contents.mainFrame === frame &&
			contents.getURL() === page;
		choosing = true;
		try {
			if (
				!contents.isFocused() ||
				!(await frame.executeJavaScript("navigator.userActivation.isActive")) ||
				!current()
			)
				return;
			const entries = await recentChats(homedir());
			if (!current()) return;
			if (!entries.length) {
				await tell(
					"No recent conversations found",
					"Choose a Claude Code or Codex session file manually.",
				);
				return;
			}
			const template: Electron.MenuItemConstructorOptions[] = [
				{ label: `Preview in ${new URL(page).host}`, enabled: false },
				{ type: "separator" },
				...entries.map(({ time, chat }) => ({
					label: `${new Date(time).toLocaleString()}   ${chat.transcript.title.replace(/[\p{C}\s]+/gu, " ")}`,
					click: () => {
						if (!current()) return;
						// Only a native selection releases the parsed dialogue to this document.
						void frame
							.executeJavaScript(
								`if (location.href === ${JSON.stringify(page)}) window.dispatchEvent(new CustomEvent("tedix-recent-chat", {detail:${JSON.stringify(chat)}}))`,
							)
							.catch(() =>
								tell(
									"Could not preview this conversation",
									"Open Import and try again.",
								),
							);
					},
				})),
			];
			await new Promise<void>((resolve) =>
				Menu.buildFromTemplate(template).popup({
					window: owner,
					callback: resolve,
				}),
			);
		} finally {
			choosing = false;
		}
	}

	function configureOsNavigation(contents: Electron.WebContents): void {
		contents.setUserAgent(
			`${contents.getUserAgent()} TedixDesktopOAuth/1 TedixRecentChats/1 ${CHAT_WINDOW_MARKS}`,
		);
		contents.on("will-navigate", (event, url) => {
			const page = contents.getURL();
			if (
				isOsPage(page) &&
				url === `${new URL(page).origin}/desktop/recent-chats`
			) {
				event.preventDefault();
				void chooseRecent(contents, page).catch(() =>
					tell(
						"Could not list recent conversations",
						"Choose a session file instead.",
					),
				);
				return;
			}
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
		contents.setWindowOpenHandler(({ url, frameName }) => {
			if (isSpeakerWindow({ url, frameName }, contents.getURL()))
				return allowSpeakerWindow();
			if (isSessionHandoff(url, contents.getURL())) {
				void shell
					.openExternal(url)
					.catch(() =>
						tell(
							"Could not open session",
							"Check that the app is installed on this computer.",
						),
					);
				return { action: "deny" };
			}
			// The chat's own window closes itself once it has asked for this.
			const chat = chatReturnPage(url, contents.getURL());
			if (chat) {
				showChat(chat);
				return { action: "deny" };
			}
			if (isChatPopOut(url, contents.getURL())) return allowChatWindow();
			if (isSignInFinish(url))
				log("page: sign-in step refused, not opened by this app");
			else if (url.startsWith("tedix:")) openAppLink(url);
			else if (refusesAppWindows(url)) void signIn();
			else if (isOsPage(url)) void contents.loadURL(url);
			else if (/^https?:/.test(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
		// The chat's window follows the same rules about where it may go.
		contents.on("did-create-window", (window, details) => {
			if (isSpeakerWindow(details, contents.getURL()))
				return lockSpeakerWindow(window.webContents);
			configureOsNavigation(window.webContents);
			configureWindowOpen(window.webContents);
			// Its page must know it runs in this app, like the page it left.
			window.webContents.setUserAgent(contents.getUserAgent());
			// While it is open, Tedix stays in the Dock.
			windowState.chatWindows.add(window);
			saveBeforeClose(window);
			window.once("closed", () => {
				windowState.chatWindows.delete(window);
				updateDock();
			});
		});
	}

	return { configureOsNavigation, configureWindowOpen };
}
