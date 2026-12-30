import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	app,
	BrowserWindow,
	globalShortcut,
	screen,
	type WebPreferences,
} from "electron";
import type { NewChatOutcome } from "./api";
import { osOrigin, windowState } from "./desktop-window-state";
import { readHotkeyPrefs, registerHotkey } from "./hotkey";
import { log } from "./log";
import { isOsHost } from "./navigation";

export type DesktopInputBar = ReturnType<typeof createDesktopInputBar>;

/**
 * The input bar: a small field near the top of the screen, like Spotlight.
 * What is typed there starts a new chat in the Tedix window.
 */
export function createDesktopInputBar({
	root,
	localPage,
	showMain,
}: {
	root: string;
	localPage: WebPreferences;
	showMain: () => void;
}) {
	let inputBar: BrowserWindow | undefined;
	/** When the bar last hid because it lost focus, so the icon's click does not reopen it. */
	let inputBarBlurredAt = 0;
	/** When the bar was last shown, to tell a real loss of focus from the one macOS causes as it appears. */
	let inputBarShownAt = 0;

	/** The system-wide shortcut for New Chat; its choice is saved in `hotkey.json` beside `window.json`. */
	function registerNewChatHotkey(): void {
		let raw: string | undefined;
		try {
			raw = readFileSync(join(app.getPath("userData"), "hotkey.json"), "utf8");
		} catch {}
		const used = registerHotkey(
			readHotkeyPrefs(raw),
			(accelerator, handler) => globalShortcut.register(accelerator, handler),
			() => openInputBar(),
		);
		log(used ? `hotkey: ${used}` : "hotkey: not registered");
	}

	function placeInputBar(window: BrowserWindow): void {
		const { workArea } = screen.getDisplayNearestPoint(
			screen.getCursorScreenPoint(),
		);
		const { width } = window.getBounds();
		window.setPosition(
			workArea.x + Math.round((workArea.width - width) / 2),
			workArea.y + Math.round(workArea.height * 0.2),
		);
	}

	/**
	 * Shows the input bar, or hides it when it is showing. `prepare` only
	 * creates it, hidden, as the app starts, so the first click shows it at
	 * once instead of after its page has loaded.
	 */
	function openInputBar(prepare = false): void {
		const existing = inputBar && !inputBar.isDestroyed() ? inputBar : undefined;
		if (prepare && existing) return;
		if (existing?.isVisible()) return existing.hide();
		if (existing && Date.now() - inputBarBlurredAt < 300) return;
		const show = (window: BrowserWindow) => {
			placeInputBar(window);
			inputBarShownAt = Date.now();
			window.show();
			window.focus();
		};
		if (existing) return show(existing);
		const window = new BrowserWindow({
			// Takes the keyboard over any app, also a full-screen one, while Tedix
			// keeps its Dock icon and menu bar.
			type: "panel",
			width: 640,
			height: 60,
			show: false,
			frame: false,
			transparent: true,
			resizable: false,
			movable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			skipTaskbar: true,
			alwaysOnTop: true,
			title: "New chat",
			webPreferences: localPage,
		});
		inputBar = window;
		window.setVisibleOnAllWorkspaces(true, {
			visibleOnFullScreen: true,
			skipTransformProcessType: true,
		});
		window.webContents.on("will-navigate", (event) => event.preventDefault());
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.on("blur", () => {
			// The first click finds Tedix in the background: bringing it forward
			// hands the keyboard to the main window a moment after the bar took
			// it, which closed the bar at once. That early loss gives it back.
			if (Date.now() - inputBarShownAt < 500) {
				setTimeout(() => {
					if (window.isDestroyed() || !window.isVisible()) return;
					window.focus();
				}, 50);
				return;
			}
			inputBarBlurredAt = Date.now();
			window.hide();
		});
		// Shown once its page is there, whichever of the two says so first.
		let shown = false;
		const first = () => {
			if (shown || window.isDestroyed()) return;
			shown = true;
			show(window);
		};
		if (!prepare) {
			window.once("ready-to-show", first);
			window.webContents.once("did-finish-load", first);
		}
		void window.loadFile(join(root, "input.html"));
	}

	/**
	 * Starts a new chat in the Tedix window with `text`: opens a new chat,
	 * waits for its message field, fills it in and sends it. When the page
	 * cannot send yet, the text stays in the field for the person to send.
	 * Any outcome but `sent` or `filled` leaves the text with the bar.
	 */
	async function newChat(
		text: string,
		draftOnly = false,
	): Promise<NewChatOutcome> {
		inputBar?.hide();
		showMain();
		const view = windowState.os;
		if (!view || view.webContents.isDestroyed()) {
			log("chat: new chat from the menu bar (no window)");
			return "no window";
		}
		const current = URL.parse(view.webContents.getURL());
		const origin =
			current && isOsHost(current.host) ? current.origin : osOrigin();
		try {
			await view.webContents.loadURL(`${origin}/chat`);
		} catch {
			/* A redirect, such as to the sign-in, ends the load early. */
		}
		const outcome: NewChatOutcome = await view.webContents
			.executeJavaScript(
				`(async (text) => {
					const wait = () => new Promise((resolve) => setTimeout(resolve, 200));
					for (let tries = 0; tries < 75; tries++) {
						if (location.pathname === "/login") return "sign-in";
						// The chat with a picked tedi and the workspace chat name their field differently.
						const field = document.querySelector('textarea[aria-label^="Message"]');
						if (field && !field.readOnly) {
							if (${draftOnly} && field.value) return "no message field";
							const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
							set.call(field, text);
							field.dispatchEvent(new Event("input", { bubbles: true }));
							field.focus();
							if (${draftOnly}) return "filled";
							for (let waited = 0; waited < 25; waited++) {
								await wait();
								const send = field.closest("form")?.querySelector('button[type="submit"]');
								if (send && !send.disabled) {
									send.click();
									return "sent";
								}
							}
							return "filled";
						}
						await wait();
					}
					return "no message field";
				})(${JSON.stringify(text)})`,
			)
			.catch(() => "page error");
		log(`chat: new chat from the menu bar (${outcome})`);
		return outcome;
	}

	return {
		get window() {
			return inputBar;
		},
		newChat,
		openInputBar,
		registerNewChatHotkey,
	};
}
