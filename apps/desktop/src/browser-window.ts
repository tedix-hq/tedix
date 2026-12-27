import { randomUUID } from "node:crypto";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { BrowserWindow } from "electron";
import { controlPage } from "./browser-control";
import { tabRecorder } from "./browser-recording";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	pickBrowserFiles,
	secureBrowserUrl,
} from "./browser-surface";
import { isTedixSignInHost } from "./navigation";

/** In Tedix a tedi could approve its own requests as the person. */
export const TEDIX_PAGE_REFUSED =
	"Tedix pages cannot be opened in a browser tab for a tedi, because a tedi could approve its own requests there.";

const toolbar = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{margin:0;background:#19191c;color:white;font:13px system-ui;display:flex;align-items:center;gap:8px;padding:0 10px;height:48px;-webkit-app-region:drag}
span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}a{color:white;text-decoration:none;padding:6px;border-radius:6px;-webkit-app-region:no-drag}a:hover{background:#444}#control{background:#315fc2}#recording{white-space:nowrap;background:#c62828}[hidden]{display:none}body.docked{-webkit-app-region:no-drag}body.docked .floating{display:none}</style>
<a href="https://controls.invalid/back" title="Go back while in control">←</a><span></span><a id="recording" href="https://controls.invalid/stop-recording" title="This tab is being recorded. Click to stop." hidden>● Stop</a><a id="control" href="https://controls.invalid/control">Take control</a>
<a class="floating" href="https://controls.invalid/size" title="Resize">⤢</a><a class="floating" href="https://controls.invalid/min" title="Minimize">−</a><a href="https://controls.invalid/close" title="Close">✕</a>`;

export async function openBrowserWindow(
	parent: BrowserWindow,
	url: string,
	onClose: () => void,
	/** Use the profile that keeps the person's sign-ins between tabs. */
	keepSignIns = false,
) {
	const origin = new URL(url).origin;
	const { win, page, close, place } = createBrowserSurface(
		parent,
		keepSignIns ? "persist:tedix-agent-browser" : randomUUID(),
		onClose,
	);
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
	const control = controlPage(page, origin, {
		recorder,
		onTransfer() {
			render();
			win.show();
			if (control.human) page.focus();
		},
		onClose() {
			close();
			return "Closed";
		},
		pickFiles(multiple) {
			win.show();
			return pickBrowserFiles(
				win,
				`The Tedi using this tab asks for a file. ${origin} receives what you pick.`,
				multiple,
			);
		},
	});
	function render() {
		const { human } = control;
		const label =
			(human ? "You · " : "Tedi · ") +
			(URL.parse(page.getURL())?.origin || origin);
		void win.webContents
			.executeJavaScript(
				`document.querySelector("span").textContent=${JSON.stringify(label)};document.querySelector("#control").textContent="${human ? (control.onSite() ? "Hand back" : "Return to site first") : "Take control"}";document.querySelector("#recording").hidden=${!recorder.current}`,
			)
			.catch(close);
	}
	win.webContents.on("will-navigate", (event, destination) => {
		event.preventDefault();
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
		place,
		origin,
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
