import { randomUUID } from "node:crypto";
import { BrowserWindow, WebContentsView } from "electron";
import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { operatePage } from "./browser-page";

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
	const bounds = parent.getContentBounds();
	const width = Math.min(560, bounds.width),
		height = Math.min(420, bounds.height);
	const prefs = {
		sandbox: true,
		contextIsolation: true,
		nodeIntegration: false,
		devTools: false,
		disableDialogs: true,
	};
	const win = new BrowserWindow({
		parent,
		frame: false,
		show: false,
		width,
		height,
		minWidth: 380,
		minHeight: 220,
		x: bounds.x + bounds.width - width - 10,
		y: bounds.y + bounds.height - height - 10,
		webPreferences: { ...prefs, partition: randomUUID() },
	});
	const view = new WebContentsView({
		webPreferences: {
			...prefs,
			partition: keepSignIns ? "persist:tedix-agent-browser" : randomUUID(),
		},
	});
	const page = view.webContents;
	const session = page.session;
	session.setPermissionCheckHandler(() => false);
	session.setPermissionRequestHandler((_contents, _permission, callback) =>
		callback(false),
	);
	session.on("will-download", (event) => event.preventDefault());
	page.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.contentView.addChildView(view);
	function layout() {
		const [w, h] = win.getContentSize();
		view.setBounds({ x: 0, y: 48, width: w!, height: h! - 48 });
	}
	layout();
	win.on("resize", layout);
	let docked = false;
	function place(slot: Electron.Rectangle | null) {
		if (win.isDestroyed() || parent.isDestroyed()) return;
		if (docked !== Boolean(slot)) {
			docked = Boolean(slot);
			if (win.isMaximized()) win.unmaximize();
			if (win.isMinimized()) win.restore();
			win.setMinimumSize(docked ? 240 : 380, docked ? 120 : 220);
			win.setResizable(!docked);
			win.setMinimizable(!docked);
			win.setMaximizable(!docked);
			win.setHasShadow(!docked);
			void win.webContents
				.executeJavaScript(
					`document.body.classList.toggle("docked", ${docked})`,
				)
				.catch(close);
			if (!slot) {
				const area = parent.getContentBounds();
				win.setBounds({
					x: area.x + area.width - width - 10,
					y: area.y + area.height - height - 10,
					width,
					height,
				});
			}
		}
		if (!slot) return;
		const current = win.getBounds();
		if (
			current.x !== slot.x ||
			current.y !== slot.y ||
			current.width !== slot.width ||
			current.height !== slot.height
		)
			win.setBounds(slot);
	}
	let human = false,
		busy = false,
		epoch = 0;
	const close = () => {
		if (!win.isDestroyed()) win.destroy();
	};
	parent.once("closed", close);
	const timer = setTimeout(close, 30 * 60_000);
	win.once("closed", () => {
		parent.off("closed", close);
		clearTimeout(timer);
		onClose();
		if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false });
		if (!keepSignIns) void session.clearStorageData().catch(() => {});
	});
	page.once("render-process-gone", close);
	page.once("destroyed", close);
	const allowed = (value: string) => {
		const next = URL.parse(value);
		return (
			next?.protocol === "https:" &&
			!next.username &&
			!next.password &&
			(human || next.origin === origin)
		);
	};
	page.on("will-navigate", (event, destination) => {
		if (!allowed(destination)) event.preventDefault();
	});
	page.on("will-redirect", (event, destination, _inPlace, main) => {
		if (main && !allowed(destination)) event.preventDefault();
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
				if (docked) break;
				if (win.isMaximized()) win.unmaximize();
				else win.maximize();
				break;
			case "https://controls.invalid/min":
				if (!docked) win.minimize();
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
