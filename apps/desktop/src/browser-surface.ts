import { randomUUID } from "node:crypto";
import { BrowserWindow, dialog, screen, WebContentsView } from "electron";
import { TOOLBAR_HEIGHT } from "./browser-chrome";
import { guardDownloads } from "./browser-downloads";
import { agentCursor } from "./browser-cursor";
import {
	answerPasskeyAccounts,
	pagePasskeys,
	passkeyPreload,
} from "./browser-passkeys";

const guests = new WeakSet<Electron.WebContents>();
const restrictedSessions = new WeakSet<Electron.Session>();

export function isBrowserGuest(contents: Electron.WebContents) {
	return guests.has(contents);
}

/** Browser chrome and the untrusted guest never share a renderer or a session. */
export function createBrowserSurface(
	parent: BrowserWindow,
	partition: string,
	onClose: () => void,
	/** Only a tab the person opened gets DevTools, never one a tedi opened. */
	devTools = false,
) {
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
		// It is part of the Tedix window, so moving to it takes no extra click.
		acceptFirstMouse: true,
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
			devTools,
			partition,
			preload: passkeyPreload(),
		},
	});
	const page = view.webContents;
	guests.add(page);
	const session = page.session;
	if (!restrictedSessions.has(session)) {
		restrictedSessions.add(session);
		session.setPermissionCheckHandler(() => false);
		session.setPermissionRequestHandler((_contents, _permission, callback) =>
			callback(false),
		);
		guardDownloads(session);
		answerPasskeyAccounts(session);
	}
	page.setWindowOpenHandler(() => ({ action: "deny" }));
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.contentView.addChildView(view);
	// While the Tedix window has focus, Chromium counts this window as covered
	// and stops drawing it. Keep drawing for as long as it is on screen.
	const keepDrawing = (on: boolean) => {
		for (const contents of [win.webContents, page])
			if (!contents.isDestroyed()) contents.setBackgroundThrottling(!on);
	};
	win.on("show", () => keepDrawing(true));
	win.on("hide", () => keepDrawing(false));
	const cursor = agentCursor(win, view);
	const passkeys = pagePasskeys(page, win);
	/** The person was in the page, not the toolbar, when the window lost focus. */
	let inPage = false;
	let leftInPage = false;
	page.on("focus", () => (inPage = true));
	win.webContents.on("focus", () => (inPage = false));
	win.on("blur", () => (leftInPage = inPage));
	win.on("focus", () => {
		// The Mac's AutoFill sheet leaves a panel on this window. Once the app was
		// hidden and shown again, that panel would keep every click from a window
		// that has a parent, unless it is attached anew.
		const owner = win.getParentWindow();
		if (owner) {
			win.setParentWindow(null);
			win.setParentWindow(owner);
		}
		// After the sheet the toolbar has the focus, and Enter would reload the
		// page instead of signing in.
		if (leftInPage && !passkeys.refused) page.focus();
	});
	let toolbarHeight = TOOLBAR_HEIGHT;
	let docked = false;
	/** The small player over the chat, not the side panel. */
	let mini = false;
	let fitPage = (area: Electron.Rectangle, _mini: boolean) => area;
	let onMini = () => {};
	function layout() {
		const [w, h] = win.getContentSize();
		view.setBounds(
			fitPage(
				{
					x: 0,
					y: toolbarHeight,
					width: w!,
					height: Math.max(0, h! - toolbarHeight),
				},
				mini,
			),
		);
		// The place it points at has moved.
		cursor.hide();
	}
	layout();
	win.on("resize", layout);
	function place(slot: Electron.Rectangle | null, asMini = false) {
		if (win.isDestroyed() || parent.isDestroyed()) return;
		if (mini !== (Boolean(slot) && asMini)) {
			mini = !mini;
			void win.webContents
				.executeJavaScript(`document.body.classList.toggle("mini", ${mini})`)
				.catch(close);
			if (docked && slot) setMinimum();
			onMini();
			// Only at its new size, so the page is not laid out twice.
			if (slot) win.setBounds(slot);
			layout();
		}
		if (docked !== Boolean(slot)) {
			docked = Boolean(slot);
			if (win.isMaximized()) win.unmaximize();
			if (win.isMinimized()) win.restore();
			setMinimum();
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
				// A short parent near the top must not push the controls off screen.
				const { workArea } = screen.getDisplayMatching(area);
				win.setBounds({
					x: Math.max(workArea.x, area.x + area.width - width - 10),
					y: Math.max(workArea.y, area.y + area.height - height - 10),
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
	function setMinimum() {
		if (mini) win.setMinimumSize(80, 45);
		else win.setMinimumSize(docked ? 240 : 380, docked ? 120 : 220);
	}
	const close = () => {
		if (!win.isDestroyed()) win.destroy();
	};
	/**
	 * A floating tab stays on screen, and inside the Tedix window while it lies
	 * over it. One the person moved beside the window stays beside it.
	 */
	function keepOnScreen() {
		if (
			docked ||
			win.isDestroyed() ||
			!win.isVisible() ||
			!win.getParentWindow()
		)
			return;
		const current = win.getBounds();
		const over = parent.getContentBounds();
		const { workArea } = screen.getDisplayMatching(over);
		const inside =
			current.x < over.x + over.width &&
			current.x + current.width > over.x &&
			current.y < over.y + over.height &&
			current.y + current.height > over.y &&
			current.width <= Math.min(over.width, workArea.width) &&
			current.height <= Math.min(over.height, workArea.height);
		const area = inside ? over : workArea;
		const width = Math.min(current.width, workArea.width);
		const height = Math.min(current.height, workArea.height);
		const clamp = (at: number, start: number, room: number) =>
			Math.max(start, Math.min(at, start + room));
		const x = clamp(
			clamp(current.x, area.x, area.width - width),
			workArea.x,
			workArea.width - width,
		);
		const y = clamp(
			clamp(current.y, area.y, area.height - height),
			workArea.y,
			workArea.height - height,
		);
		if (x !== current.x || y !== current.y || width !== current.width)
			win.setBounds({ x, y, width, height });
	}
	parent.on("resize", keepOnScreen);
	parent.on("move", keepOnScreen);
	parent.once("closed", close);
	win.once("closed", () => {
		cursor.end();
		parent.off("closed", close);
		parent.off("resize", keepOnScreen);
		parent.off("move", keepOnScreen);
		if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false });
		if (!session.isPersistent()) {
			void session.clearStorageData().catch(() => {});
			void session.clearCache().catch(() => {});
		}
		onClose();
	});
	page.once("render-process-gone", close);
	page.once("destroyed", close);
	return {
		win,
		page,
		close,
		place,
		pageBounds: () => view.getBounds(),
		/** Linux does not draw a hidden window, and its page gets no real input. */
		drawn: () =>
			process.platform !== "linux" || win.isVisible() || win.isMinimized(),
		cursor,
		passkeys,
		get mini() {
			return mini;
		},
		/** Called when the tab enters or leaves the mini player. */
		setOnMini(changed: () => void) {
			onMini = changed;
		},
		/** Hides the page while the toolbar window draws something in its place. */
		setPageShown(shown: boolean) {
			if (!page.isDestroyed() && view.getVisible() !== shown)
				view.setVisible(shown);
		},
		setToolbarHeight(height: number) {
			toolbarHeight = height;
			layout();
		},
		/** Chooses where the page goes in the room below the toolbar. */
		setPageFit(fit: typeof fitPage) {
			fitPage = fit;
			layout();
		},
	};
}

/**
 * The person picks files for the page in the computer's own dialog. The tedi learns
 * neither their names nor where they are. Null when the tab is not on screen.
 */
export async function pickBrowserFiles(
	win: BrowserWindow,
	message: string,
	multiple: boolean,
) {
	// A docked tab that was just brought forward appears a moment later.
	for (let tries = 0; tries < 20; tries++) {
		if (win.isDestroyed() || win.isVisible()) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (win.isDestroyed() || !win.isVisible()) return null;
	const picked = await dialog.showOpenDialog(win, {
		message,
		// Linux shows no message in this dialog.
		...(process.platform === "linux" ? { title: message } : {}),
		buttonLabel: "Add to page",
		properties: [
			"openFile",
			...(multiple ? (["multiSelections"] as const) : []),
		],
	});
	return picked.canceled ? [] : picked.filePaths;
}

export function secureBrowserUrl(value: string) {
	const url = URL.parse(value);
	return url?.protocol === "https:" && !url.username && !url.password
		? url
		: null;
}

/** Every name of this Mac itself, also those only HTTPS may open. */
export const isLocalHost = (hostname: string) =>
	/^((.+\.)?localhost\.?|127\.[\d.]+|0\.0\.0\.0|\[::1?\]|\[::ffff:7f.*\])$/.test(
		hostname,
	);

/** What a person may open: HTTPS, or a dev server on this Mac over HTTP. */
export function personBrowserUrl(value: string) {
	const url = URL.parse(value);
	return url?.protocol === "http:" &&
		["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
		!url.username &&
		!url.password
		? url
		: secureBrowserUrl(value);
}

export function guardBrowserNavigation(
	page: Electron.WebContents,
	allowed: (url: string) => boolean,
) {
	page.on("will-navigate", (event, url) => {
		if (!allowed(url)) event.preventDefault();
	});
	page.on("will-redirect", (event, url, _inPlace, main) => {
		if (main && !allowed(url)) event.preventDefault();
	});
}
