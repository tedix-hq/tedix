import { randomUUID } from "node:crypto";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { BrowserWindow } from "electron";
import {
	chromeStyles,
	icons,
	ROW_HEIGHT,
	TOOLBAR_HEIGHT,
} from "./browser-chrome";
import { controlPage } from "./browser-control";
import { downloadRow, tabDownloads } from "./browser-downloads";
import { tabRecorder } from "./browser-recording";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	pickBrowserFiles,
	secureBrowserUrl,
} from "./browser-surface";
import { isTedixSignInHost } from "./navigation";
import type { WorkspaceFiles } from "./workspace-files";
import { emulatePage, pageInMini } from "./page-emulation";

/** In Tedix a tedi could approve its own requests as the person. */
export const TEDIX_PAGE_REFUSED =
	"Tedix pages cannot be opened in a browser tab for a tedi, because a tedi could approve its own requests there.";

const toolbar = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>${chromeStyles}</style>
<header>
<a class="icon" href="https://controls.invalid/back" aria-label="Back" title="Go back while in control">${icons.back}</a>
<div class="address shown"><div class="host">${icons.lock}<span id="host"></span></div></div>
<a class="action recording" id="recording" href="https://controls.invalid/stop-recording" title="This tab is being recorded. Click to stop." hidden>● Stop</a>
<a class="icon floating wide" href="https://controls.invalid/size" aria-label="Resize" title="Resize">${icons.resize}</a>
<a class="icon floating" href="https://controls.invalid/min" aria-label="Minimize" title="Minimize">${icons.minimize}</a>
<a class="icon" href="https://controls.invalid/close" aria-label="Close" title="Close">${icons.close}</a>
</header>
<div class="row on" id="share">
<span class="banner-icon">${icons.bot}</span>
<span class="banner-text" role="status"></span>
<a class="action" id="control" href="https://controls.invalid/control">Take control</a>
<a class="action mini-only" href="https://controls.invalid/close" title="Close this tab">Stop</a>
</div>
${downloadRow}`;

export async function openBrowserWindow(
	parent: BrowserWindow,
	url: string,
	onClose: () => void,
	/** Use the profile that keeps the person's sign-ins between tabs. */
	keepSignIns: boolean,
	/** The Files of the chat's workspace, once that chat was open here. */
	chatFiles: () => WorkspaceFiles | null,
) {
	const origin = new URL(url).origin;
	const surface = createBrowserSurface(
		parent,
		keepSignIns ? "persist:tedix-agent-browser" : randomUUID(),
		onClose,
	);
	const { win, page, close, place } = surface;
	function layoutToolbar() {
		surface.setToolbarHeight(
			(surface.mini ? 0 : TOOLBAR_HEIGHT) +
				ROW_HEIGHT * (downloads.shown ? 2 : 1),
		);
	}
	surface.setOnMini(layoutToolbar);
	surface.setPageFit(pageInMini(emulatePage(page)));
	/** The tab belongs to the chat it was seen in, and hides outside of it. */
	let inChat = false;
	/** A tab that has its place in a chat does not jump in front of the rest. */
	const bringForward = () => {
		if (!inChat) win.show();
	};
	const timer = setTimeout(close, 30 * 60_000);
	win.once("closed", () => clearTimeout(timer));
	let refusedTedix = false;
	guardBrowserNavigation(page, (value) => {
		const next = secureBrowserUrl(value);
		if (next && isTedixSignInHost(next.hostname)) {
			refusedTedix ||= !control.human;
			return false;
		}
		return Boolean(next && control.allows(next));
	});
	const recorder = tabRecorder(page, () => {
		if (!win.isDestroyed()) render();
	});
	const downloads = tabDownloads(page, {
		update(code) {
			if (!win.isDestroyed())
				void win.webContents.executeJavaScript(code).catch(() => {});
		},
		onRow() {
			if (!win.isDestroyed()) layoutToolbar();
		},
		tedi: () =>
			control.human ? null : { name: "The Tedi", origin, files: chatFiles() },
	});
	layoutToolbar();
	const control = controlPage(page, origin, {
		recorder,
		downloads,
		cursor: surface.cursor,
		passkeys: surface.passkeys,
		drawnWidth: () => surface.pageBounds().width,
		drawn: surface.drawn,
		onTransfer() {
			render();
			bringForward();
			if (control.human) page.focus();
		},
		onClose() {
			close();
			return "Closed";
		},
		pickFiles(multiple) {
			bringForward();
			return pickBrowserFiles(
				win,
				`The Tedi using this tab asks for a file. ${origin} receives what you pick.`,
				multiple,
			);
		},
	});
	function render() {
		const { human } = control;
		const host = URL.parse(page.getURL())?.host || new URL(origin).host;
		const text = human
			? "You have control · the Tedi is paused"
			: "The Tedi is using this tab";
		void win.webContents
			.executeJavaScript(
				`document.querySelector("#host").textContent=${JSON.stringify(host)};
				document.querySelector(".banner-text").textContent=${JSON.stringify(text)};
				document.querySelector("#share").classList.toggle("human",${human});
				document.querySelector("#control").textContent="${human ? (control.onSite() ? "Hand back" : "Return to site first") : "Take control"}";
				document.querySelector("#recording").hidden=${!recorder.current}`,
			)
			.catch(close);
	}
	win.webContents.on("will-navigate", (event, destination) => {
		event.preventDefault();
		const url = URL.parse(destination);
		if (url && downloads.handle(url)) return;
		switch (destination) {
			case "https://controls.invalid/back":
				if (control.human && page.navigationHistory.canGoBack())
					page.navigationHistory.goBack();
				break;
			case "https://controls.invalid/control":
				control.transfer();
				break;
			case "https://controls.invalid/stop-recording":
				void recorder.stop();
				break;
			case "https://controls.invalid/size":
				if (!win.isResizable()) break;
				if (win.isMaximized()) win.unmaximize();
				else win.maximize();
				break;
			case "https://controls.invalid/min":
				if (win.isMinimizable()) win.minimize();
				break;
			case "https://controls.invalid/close":
				close();
				break;
		}
	});
	try {
		await win.loadURL(
			"data:text/html;charset=utf-8," + encodeURIComponent(toolbar),
		);
		page.on("did-navigate", render);
		render();
		win.showInactive();
		// A page can ask for a passkey as soon as it loads.
		if (!(await surface.passkeys.ready())) throw Error();
		await page.loadURL(url).catch((error) => {
			if (!refusedTedix) throw error;
		});
	} catch {
		close();
		throw Error("Could not load approved site");
	}
	if (refusedTedix) {
		close();
		return TEDIX_PAGE_REFUSED;
	}
	return {
		close,
		/** Null means a window of its own, until the tab's chat was on screen. */
		place(slot: Electron.Rectangle | null, mini = false, ownChat = false) {
			if (win.isDestroyed()) return;
			inChat ||= ownChat;
			if (!slot && inChat) {
				if (win.isVisible()) win.hide();
				return;
			}
			place(slot, mini);
			if (inChat && !win.isVisible()) win.showInactive();
		},
		origin,
		setWorkspace: downloads.setWorkspace,
		get paused() {
			return control.human;
		},
		get recording() {
			return Boolean(recorder.current);
		},
		async run(action: BrowserAction) {
			// A page's own script or a click can lead to Tedix after the tab opened.
			const looks =
				action.action === "snapshot" || action.action === "screenshot";
			if (looks && refusedTedix && !control.human) {
				refusedTedix = false;
				return TEDIX_PAGE_REFUSED;
			}
			return control.run(action);
		},
	};
}
