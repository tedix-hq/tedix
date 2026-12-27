import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { operatePage } from "./browser-page";
import {
	createBrowserSurface,
	guardBrowserNavigation,
	secureBrowserUrl,
} from "./browser-surface";

const toolbar = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{margin:0;background:#19191c;color:white;font:13px system-ui;display:flex;align-items:center;gap:8px;padding:0 10px;height:48px;-webkit-app-region:drag}
span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}a{color:white;text-decoration:none;padding:6px;border-radius:6px;-webkit-app-region:no-drag}a:hover{background:#444}#control{background:#315fc2}body.docked{-webkit-app-region:no-drag}body.docked .floating{display:none}</style>
<a href="https://controls.invalid/back" title="Go back while in control">←</a><span></span><a id="control" href="https://controls.invalid/control">Take control</a>
<a class="floating" href="https://controls.invalid/size" title="Resize">⤢</a><a class="floating" href="https://controls.invalid/min" title="Minimize">−</a><a href="https://controls.invalid/close" title="Close">✕</a>`;

export async function openBrowserWindow(
	parent: BrowserWindow,
	url: string,
	onClose: () => void,
	/** Use the profile that keeps the person's sign-ins between tabs. */
	keepSignIns = false,
) {
	const origin = new URL(url).origin;
	let human = false;
	let busy = false;
	let epoch = 0;
	const { win, page, close, place } = createBrowserSurface(
		parent,
		keepSignIns ? "persist:tedix-agent-browser" : randomUUID(),
		onClose,
	);
	const timer = setTimeout(close, 30 * 60_000);
	win.once("closed", () => clearTimeout(timer));
	guardBrowserNavigation(page, (value) => {
		const next = secureBrowserUrl(value);
		return Boolean(next && (human || next.origin === origin));
	});
	page.on("before-input-event", (event) => {
		if (!human) event.preventDefault();
	});
	page.on("before-mouse-event", (event) => {
		if (!human) event.preventDefault();
	});
	function render() {
		const label =
			(human ? "You · " : "Tedi · ") +
			(URL.parse(page.getURL())?.origin || origin);
		void win.webContents
			.executeJavaScript(
				`document.querySelector("span").textContent=${JSON.stringify(label)};document.querySelector("#control").textContent="${human ? (allowedForAgent() ? "Hand back" : "Return to site first") : "Take control"}"`,
			)
			.catch(close);
	}
	function transfer() {
		if (busy || (human && !allowedForAgent())) return;
		human = !human;
		epoch++;
		render();
		win.show();
		if (human) page.focus();
	}
	function allowedForAgent() {
		return URL.parse(page.getURL())?.origin === origin;
	}
	win.webContents.on("will-navigate", (event, destination) => {
		event.preventDefault();
		switch (destination) {
			case "https://controls.invalid/back":
				if (human && page.navigationHistory.canGoBack())
					page.navigationHistory.goBack();
				break;
			case "https://controls.invalid/control":
				transfer();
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
		await page.loadURL(url);
	} catch {
		close();
		throw Error("Could not load approved site");
	}
	return {
		close,
		place,
		async run(action: BrowserAction) {
			if (human) return "Paused for human control. Wait for handback.";
			if (busy) return "Browser busy";
			if (action.action === "close") {
				close();
				return "Closed";
			}
			if (action.action === "handoff") {
				transfer();
				return "Waiting for human control to finish";
			}
			if (!allowedForAgent()) return "Outside approved site";
			busy = true;
			try {
				const code = `(${operatePage.toString()})(${JSON.stringify(action)},${JSON.stringify(origin)},${epoch})`;
				return (await page.executeJavaScriptInIsolatedWorld(101, [
					{ code },
				])) as string;
			} finally {
				busy = false;
			}
		},
	};
}
