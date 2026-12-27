import { randomUUID } from "node:crypto";
import { type BrowserWindow, dialog, Menu } from "electron";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	secureBrowserUrl,
} from "./browser-surface";

const controls = "https://controls.invalid";
const toolbar = (privateTab: boolean) => `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${controls}">
<style>
*{box-sizing:border-box}body{margin:0;color:#171719;background:#f5f5f7;font:13px system-ui}
header,#find{display:flex;align-items:center;gap:4px;padding:0 6px}
header{height:48px;-webkit-app-region:drag}body.docked header{-webkit-app-region:no-drag}
form,address{margin:0}form,button,a{-webkit-app-region:no-drag}
button,a{font:inherit;color:inherit;background:transparent;border:0;border-radius:5px;text-decoration:none;padding:5px 6px;cursor:pointer}
button:hover,a:hover{background:#8883}button:disabled{opacity:.4;cursor:default}
input{width:100%;min-width:0;font:inherit;color:inherit;background:#8882;border:1px solid #8886;border-radius:6px;padding:5px}
#navigation,#search{min-width:0;flex:1}#find{height:36px}#status{height:28px;padding:4px 8px} [hidden]{display:none!important}
small{white-space:nowrap}body.docked .floating{display:none}
@media(prefers-color-scheme:dark){body{color:#f3f3f4;background:#222224}}
</style>
<header>
<form action="${controls}/back"><button id="back" aria-label="Back" title="Back" disabled>←</button></form>
<form action="${controls}/forward"><button id="forward" aria-label="Forward" title="Forward" disabled>→</button></form>
<form action="${controls}/reload"><button id="reload" aria-label="Reload" title="Reload" disabled>↻</button></form>
<form id="navigation" action="${controls}/navigate">
<input id="address" name="url" aria-label="Address" placeholder="Enter an HTTPS address" autocomplete="off" spellcheck="false">
</form>
${privateTab ? "<small>Private</small>" : ""}
<a href="${controls}/menu" aria-label="Browser menu" title="Browser menu">⋯</a>
<a class="floating" href="${controls}/close" aria-label="Close browser" title="Close browser">✕</a>
</header>
<div id="find" hidden>
<form id="search" action="${controls}/find">
<input id="query" name="query" aria-label="Find on page" placeholder="Find on page" autocomplete="off">
</form>
<span id="count" aria-live="polite"></span>
<a href="${controls}/end-find" aria-label="Close find">✕</a>
</div>
<div id="status" role="status" hidden></div>`;

function addressUrl(input: string) {
	const text = input.trim();
	// Accept bare hostnames, including a port, and validate explicit schemes.
	const hostWithPort = /^(?:localhost|[^/:?#]+\.[^/:?#]+):\d+(?:[/?#]|$)/i.test(
		text,
	);
	const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(text);
	return text
		? secureBrowserUrl(hasScheme && !hostWithPort ? text : `https://${text}`)
		: null;
}

export function openPersonBrowser(
	parent: BrowserWindow,
	privateTab: boolean,
	onClose: () => void,
	onDockChange: () => void,
) {
	const surface = createBrowserSurface(
		parent,
		privateTab ? randomUUID() : "persist:tedix-person-browser",
		onClose,
	);
	const { win, page, close, place } = surface;
	const chrome = win.webContents;
	let floating = false;
	let ready = false;
	// A click does not reorder windows that share a parent.
	win.on("focus", () => {
		if (floating) win.moveTop();
	});
	let focusAddress = true;
	let finding = false;
	let status = "";
	let findRequest: number | undefined;
	let lastQuery = "";
	const updateChrome = (code: string) => {
		void chrome.executeJavaScript(code).catch(() => {});
	};

	function showStatus(message: string) {
		status = message;
		surface.setToolbarHeight(48 + (finding ? 36 : 0) + (status ? 28 : 0));
		updateChrome(`document.querySelector("#status").hidden = ${!status};
			document.querySelector("#status").textContent = ${JSON.stringify(status)};`);
	}
	function setFind(open: boolean) {
		finding = open;
		lastQuery = "";
		findRequest = undefined;
		if (!open) page.stopFindInPage("clearSelection");
		updateChrome(`document.querySelector("#find").hidden = ${!open};
			document.querySelector("#count").textContent = "";
			if (${open}) document.querySelector("#query").select();`);
		showStatus("");
	}
	function updateAddress() {
		const url = secureBrowserUrl(page.getURL());
		const history = page.navigationHistory;
		updateChrome(`{
			const address = document.querySelector("#address");
			const url = ${JSON.stringify(url?.href ?? "")};
			if (document.activeElement !== address || address.value === address.defaultValue) address.value = url;
			address.defaultValue = url;
			document.querySelector("#back").disabled = ${!history.canGoBack()};
			document.querySelector("#forward").disabled = ${!history.canGoForward()};
			document.querySelector("#reload").disabled = ${!url};
		}`);
	}
	guardBrowserNavigation(page, (url) => Boolean(secureBrowserUrl(url)));
	page.on("did-navigate", updateAddress);
	page.on("did-navigate-in-page", updateAddress);
	page.on("did-stop-loading", updateAddress);
	page.on("did-fail-load", (_event, code, _description, _url, main) => {
		if (main && code !== -3) showStatus("This page could not be loaded.");
	});
	page.on("did-start-loading", () => showStatus(""));
	page.on("found-in-page", (_event, result) => {
		if (result.requestId !== findRequest || !result.finalUpdate) return;
		updateChrome(
			`document.querySelector("#count").textContent = "${result.activeMatchOrdinal} / ${result.matches}";`,
		);
	});

	function changeDock() {
		floating = !floating;
		if (floating) {
			place(null);
			win.show();
		} else {
			win.hide();
		}
		onDockChange();
	}
	async function clear(kind: "cookies" | "cache") {
		if (kind === "cookies") {
			const answer = await dialog.showMessageBox(win, {
				type: "question",
				message: "Clear cookies for this browser profile?",
				detail: privateTab
					? "This clears cookies in this private tab."
					: "This clears cookies in all Default tabs and may sign you out.",
				buttons: ["Cancel", "Clear cookies"],
				defaultId: 0,
				cancelId: 0,
			});
			if (answer.response !== 1 || win.isDestroyed()) return;
			await page.session.clearStorageData({ storages: ["cookies"] });
		} else {
			await page.session.clearCache();
		}
		if (!win.isDestroyed())
			showStatus(kind === "cookies" ? "Cookies cleared." : "Cache cleared.");
	}
	function showMenu() {
		const levels = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
		const current = page.getZoomFactor();
		const clearProfile = (kind: "cookies" | "cache") =>
			void clear(kind).catch(() => {
				if (!win.isDestroyed())
					showStatus("Could not clear this browser profile.");
			});
		Menu.buildFromTemplate([
			{
				label: "Find on page",
				enabled: Boolean(page.getURL()),
				click: () => setFind(true),
			},
			{
				label: `Zoom (${Math.round(current * 100)}%)`,
				submenu: levels.map((level) => ({
					label: `${Math.round(level * 100)}%`,
					type: "radio",
					checked: Math.abs(level - current) < 0.01,
					click: () => page.setZoomFactor(level),
				})),
			},
			{
				label: floating ? "Dock in side panel" : "Open in separate window",
				click: changeDock,
			},
			{ type: "separator" },
			{ label: "Clear cookies", click: () => clearProfile("cookies") },
			{ label: "Clear cache", click: () => clearProfile("cache") },
		]).popup({ window: win });
	}

	chrome.on("will-navigate", (event, destination) => {
		event.preventDefault();
		const target = URL.parse(destination);
		if (target?.origin !== controls) return;
		const history = page.navigationHistory;
		switch (target.pathname) {
			case "/navigate": {
				const url = addressUrl(target.searchParams.get("url") ?? "");
				if (!url) {
					showStatus("Enter a valid HTTPS address.");
					break;
				}
				updateChrome('document.querySelector("#address").blur()');
				void page.loadURL(url.href).catch(() => {});
				break;
			}
			case "/back":
				if (history.canGoBack()) history.goBack();
				break;
			case "/forward":
				if (history.canGoForward()) history.goForward();
				break;
			case "/reload":
				page.reload();
				break;
			case "/menu":
				showMenu();
				break;
			case "/close":
				close();
				break;
			case "/find": {
				const query = target.searchParams.get("query") ?? "";
				if (query) {
					findRequest = page.findInPage(query, {
						findNext: query !== lastQuery,
					});
					lastQuery = query;
				}
				break;
			}
			case "/end-find":
				setFind(false);
				break;
		}
	});
	void chrome
		.loadURL(
			`data:text/html;charset=utf-8,${encodeURIComponent(toolbar(privateTab))}`,
		)
		.then(() => {
			ready = true;
		}, close);

	return {
		close,
		get floating() {
			return floating;
		},
		float() {
			if (ready && !floating) changeDock();
		},
		/** Keeps a separate window in front of a docked one that just appeared. */
		raise() {
			if (floating && win.isVisible() && !win.isMinimized()) win.moveTop();
		},
		metadata() {
			return {
				title: page.getTitle().trim().slice(0, 160),
				origin: secureBrowserUrl(page.getURL())?.origin ?? "",
				loading: page.isLoadingMainFrame(),
			};
		},
		/** Returns whether the window just appeared, in front of the others. */
		place(slot: Electron.Rectangle | null) {
			if (!ready || floating || win.isDestroyed()) return false;
			if (!slot) {
				if (win.isVisible()) win.hide();
				return false;
			}
			place(slot);
			if (win.isVisible()) return false;
			if (focusAddress) {
				focusAddress = false;
				win.show();
				updateChrome('document.querySelector("#address").focus()');
			} else {
				win.showInactive();
			}
			return true;
		},
	};
}
