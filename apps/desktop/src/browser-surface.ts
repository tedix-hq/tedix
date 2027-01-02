import { randomUUID } from "node:crypto";
import {
	BaseWindow,
	type BrowserWindow,
	dialog,
	screen,
	WebContentsView,
} from "electron";
import { TOOLBAR_HEIGHT } from "./browser-chrome";
import { guardDownloads } from "./browser-downloads";
import { agentCursor } from "./browser-cursor";
import { guardSiteRequests, opensAnotherApp } from "./browser-site-requests";
import {
	answerPasskeyAccounts,
	pagePasskeys,
	passkeyPreload,
} from "./browser-passkeys";

const guests = new WeakSet<Electron.WebContents>();
const tabViews = new WeakMap<BaseWindow, () => WebContentsView[]>();

/**
 * The views of the tab whose own window this is: its toolbar, its page, then
 * the tedi's pointer once that has shown. For tests.
 */
export const browserTabViews = (ownWindow: BaseWindow) =>
	tabViews.get(ownWindow)?.();
const restrictedSessions = new WeakSet<Electron.Session>();
/** The open tabs of each profile that forgets everything with its last one. */
const privateTabs = new WeakMap<Electron.Session, number>();

export function isBrowserGuest(contents: Electron.WebContents) {
	return guests.has(contents);
}

const guestPreferences = {
	sandbox: true,
	contextIsolation: true,
	nodeIntegration: false,
	devTools: false,
	disableDialogs: true,
};
/** What every page of a tab starts with, also one that a page opened itself. */
export const pagePreferences = (devTools: boolean) => ({
	...guestPreferences,
	devTools,
	additionalArguments: devTools ? ["--tedix-person-tab"] : [],
	// A video's fullscreen belongs to its tab, not the Tedix window.
	disableHtmlFullscreenWindowResize: true,
	preload: passkeyPreload(),
});

/**
 * Browser chrome and the untrusted guest never share a renderer or a session.
 * A docked tab's views are views of the Tedix window itself, so the tab cannot
 * end up beside its place. Only a floating tab has a window of its own, and
 * the same live views move between the two.
 */
export function createBrowserSurface(
	parent: BrowserWindow,
	partition: string,
	onClose: () => void,
	/** Only a tab the person opened gets DevTools, never one a tedi opened. */
	devTools = false,
	/** A page that another tab opened; it keeps its profile and its opener. */
	opened?: Electron.WebContents,
	/** A tedi can read this tab even before it has been on screen. */
	renderInBackground = false,
) {
	const bounds = parent.getContentBounds();
	const width = Math.min(560, bounds.width),
		height = Math.min(420, bounds.height);
	/** Holds the tab while it floats, and while it is docked but not on screen. */
	const win = new BaseWindow({
		parent,
		frame: false,
		show: false,
		width,
		height,
		minWidth: 380,
		minHeight: 220,
		x: bounds.x + bounds.width - width - 10,
		y: bounds.y + bounds.height - height - 10,
	});
	const toolbar = new WebContentsView({
		webPreferences: { ...guestPreferences, partition: randomUUID() },
	});
	const chrome = toolbar.webContents;
	const view = new WebContentsView(
		opened
			? { webContents: opened }
			: { webPreferences: { ...pagePreferences(devTools), partition } },
	);
	const page = view.webContents;
	if (renderInBackground) {
		page.setBackgroundThrottling(false);
		// A never-shown macOS view can report visible while its new renderer
		// still has no animation frames. Apply the setting to each document.
		page.on("dom-ready", () => page.setBackgroundThrottling(false));
	}
	guests.add(page);
	const session = page.session;
	if (!restrictedSessions.has(session)) {
		restrictedSessions.add(session);
		guardSiteRequests(session);
		guardDownloads(session);
		answerPasskeyAccounts(session);
	}
	if (!session.isPersistent())
		privateTabs.set(session, (privateTabs.get(session) ?? 0) + 1);
	page.setWindowOpenHandler(() => ({ action: "deny" }));
	chrome.setWindowOpenHandler(() => ({ action: "deny" }));
	/** The toolbar under the page, then what lies over the page. */
	const views: WebContentsView[] = [toolbar, view];
	for (const one of views) win.contentView.addChildView(one);
	tabViews.set(win, () => views);
	let closed = false;
	let shown = false;
	let docked = false;
	/** The tab's place in the Tedix window while it is docked. */
	let slot: Electron.Rectangle | null = null;
	/** The views are views of the Tedix window now, not of the tab's own. */
	let inParent = false;
	const home = () => (inParent ? parent : win).contentView;
	/** The tab's area in the window that holds its views. */
	let frame: Electron.Rectangle = { x: 0, y: 0, width, height };
	/** The small player over the chat, not the side panel. */
	let mini = false;
	const closers: Array<() => void> = [];
	const host = () => (docked ? parent : win);
	const visible = () =>
		!closed && shown && host().isVisible() && !host().isMinimized();
	const cursor = agentCursor(
		{
			add(over) {
				views.push(over);
				home().addChildView(over);
			},
			remove(over) {
				views.splice(views.indexOf(over), 1);
				const holder = inParent ? parent : win;
				if (!holder.isDestroyed()) holder.contentView.removeChildView(over);
			},
		},
		view,
		visible,
	);
	const passkeys = pagePasskeys(page, chrome, host);
	/** The person was in the page, not the toolbar, when the window lost focus. */
	let inPage = false;
	let leftInPage = false;
	page.on("focus", () => (inPage = true));
	chrome.on("focus", () => (inPage = false));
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
	// A docked tab shares the Tedix window, where the person can be elsewhere.
	const leaveParent = () => {
		leftInPage = inParent && !page.isDestroyed() && page.isFocused();
	};
	const returnToParent = () => {
		if (inParent && leftInPage && !passkeys.refused && !page.isDestroyed())
			page.focus();
	};
	parent.on("blur", leaveParent);
	parent.on("focus", returnToParent);
	const showers: Array<() => void> = [];
	let toolbarHeight = (_width: number) => TOOLBAR_HEIGHT;
	let fitPage = (area: Electron.Rectangle, _mini: boolean) => area;
	let onMini = () => {};
	let fullscreen = false;
	function layout() {
		if (closed) return;
		const { x, y, width: w, height: h } = frame;
		toolbar.setBounds(frame);
		if (fullscreen) {
			view.setBounds(frame);
			cursor.hide();
			return;
		}
		const top = toolbarHeight(w);
		const fitted = fitPage(
			{
				x: 0,
				y: top,
				width: w,
				height: Math.max(0, h - top),
			},
			mini,
		);
		view.setBounds({ ...fitted, x: x + fitted.x, y: y + fitted.y });
		// The place it points at has moved.
		cursor.hide();
	}
	/** Moves the tab's area; the page is laid out only when that changed. */
	function setFrame(to: Electron.Rectangle, moved = false) {
		if (
			!moved &&
			frame.x === to.x &&
			frame.y === to.y &&
			frame.width === to.width &&
			frame.height === to.height
		)
			return;
		frame = { ...to };
		layout();
	}
	/** The tab fills its own window while it is not in the Tedix window. */
	function fillWindow(moved = false) {
		if (closed || inParent) return;
		const [w, h] = win.getContentSize();
		setFrame({ x: 0, y: 0, width: w!, height: h! }, moved);
	}
	win.on("resize", fillWindow);
	/**
	 * A docked tab on screen is a view of the Tedix window. A hidden one waits
	 * in its own hidden window at the same size, where its page stays drawn for
	 * a recording or a picture. The same live views move, so nothing reloads.
	 */
	function rehome() {
		const want = docked && shown && !closed && !parent.isDestroyed();
		const moved = want !== inParent;
		if (moved) {
			// The pointer is where the tedi last acted in the other window.
			cursor.hide();
			for (const one of views) home().removeChildView(one);
			inParent = want;
			for (const one of views) home().addChildView(one);
		}
		if (inParent && slot) return setFrame(slot, moved);
		if (slot) {
			const [w, h] = win.getContentSize();
			if (w !== slot.width || h !== slot.height)
				win.setContentSize(slot.width, slot.height);
		}
		fillWindow(moved);
	}
	/**
	 * While the Tedix window has focus, Chromium counts a floating tab as
	 * covered and stops drawing it. Keep drawing for as long as it is on screen.
	 */
	function applyShown(focus = false) {
		if (closed) return;
		rehome();
		if (!chrome.isDestroyed()) chrome.setBackgroundThrottling(!shown);
		if (!page.isDestroyed())
			page.setBackgroundThrottling(!shown && !renderInBackground);
		if (docked || !shown) {
			if (win.isVisible()) win.hide();
		} else if (focus) win.show();
		else if (!win.isVisible()) win.showInactive();
		if (shown && focus && !chrome.isDestroyed()) chrome.focus();
	}
	const setClass = (name: string, on: boolean) =>
		void chrome
			.executeJavaScript(`document.body.classList.toggle("${name}", ${on})`)
			.catch(close);
	function setMinimum() {
		if (mini) win.setMinimumSize(80, 45);
		else win.setMinimumSize(docked ? 240 : 380, docked ? 120 : 220);
	}
	/** `to` is the tab's place inside the Tedix window; null lets it float. */
	function place(to: Electron.Rectangle | null, asMini = false) {
		if (closed || parent.isDestroyed()) return;
		slot = to;
		if (mini !== (Boolean(to) && asMini)) {
			mini = !mini;
			setClass("mini", mini);
			if (docked && to) setMinimum();
			onMini();
		}
		if (docked !== Boolean(to)) {
			docked = Boolean(to);
			setClass("docked", docked);
			if (win.isMaximized()) win.unmaximize();
			if (win.isMinimized()) win.restore();
			setMinimum();
			win.setResizable(!docked);
			if (!docked) {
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
			applyShown();
		} else rehome();
	}
	function close() {
		if (closed) return;
		closed = true;
		cursor.end();
		parent.off("closed", close);
		parent.off("resize", keepOnScreen);
		parent.off("move", keepOnScreen);
		parent.off("blur", leaveParent);
		parent.off("focus", returnToParent);
		if (inParent && !parent.isDestroyed())
			for (const one of views) parent.contentView.removeChildView(one);
		if (!win.isDestroyed()) win.destroy();
		if (!chrome.isDestroyed()) chrome.close({ waitForBeforeUnload: false });
		if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false });
		const left = (privateTabs.get(session) ?? 0) - 1;
		privateTabs.set(session, left);
		if (!session.isPersistent() && left < 1) {
			void session.clearStorageData().catch(() => {});
			void session.clearCache().catch(() => {});
		}
		for (const closer of closers) closer();
		onClose();
	}
	/**
	 * A floating tab stays on screen, and inside the Tedix window while it lies
	 * over it. One the person moved beside the window stays beside it.
	 */
	function keepOnScreen() {
		if (docked || closed || !win.isVisible() || !win.getParentWindow()) return;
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
	win.once("closed", close);
	for (const contents of [chrome, page]) {
		contents.once("render-process-gone", close);
		contents.once("destroyed", close);
	}
	fillWindow();
	return {
		/** The toolbar's own renderer. */
		chrome,
		page,
		close,
		place,
		get closed() {
			return closed;
		},
		/** Runs each time the tab comes on screen. */
		onShow(shower: () => void) {
			showers.push(shower);
		},
		/** Runs once, when the tab is gone. */
		onClosed(closer: () => void) {
			closers.push(closer);
		},
		/** Asked to show, even while the window that holds it is hidden. */
		get shown() {
			return shown;
		},
		/** On screen, in the Tedix window or in its own. */
		get visible() {
			return visible();
		},
		/** `focus` also moves typing to the toolbar. */
		show(focus = false) {
			if (closed || (shown && !focus)) return;
			const was = shown;
			shown = true;
			applyShown(focus);
			if (was) return;
			// Text that changed while it was hidden must not show as it was.
			if (!chrome.isDestroyed()) chrome.invalidate();
			for (const shower of showers) shower();
		},
		hide() {
			if (closed || !shown) return;
			shown = false;
			applyShown();
		},
		/** The window that holds the tab now, for its dialogs and menus. */
		host,
		setFullscreen(active: boolean) {
			if (closed || active === fullscreen) return;
			fullscreen = active;
			toolbar.setVisible(!active);
			layout();
		},
		/** Whether the floating tab belongs to the Tedix window or stands alone. */
		setAttached(attached: boolean) {
			if (!closed) win.setParentWindow(attached ? parent : null);
		},
		/** Only a floating tab has a window to resize. */
		toggleMaximize() {
			if (closed || !win.isResizable()) return;
			if (win.isMaximized()) win.unmaximize();
			else win.maximize();
		},
		minimize() {
			if (!closed && !docked) win.minimize();
		},
		width: () => frame.width,
		/** Where the page is drawn inside the tab. */
		pageBounds: () => {
			const at = view.getBounds();
			return { ...at, x: at.x - frame.x, y: at.y - frame.y };
		},
		/** Linux does not draw a hidden window, and its page gets no real input. */
		drawn: () =>
			process.platform !== "linux" ||
			(inParent ? parent.isVisible() : win.isVisible() || win.isMinimized()),
		cursor,
		passkeys,
		get mini() {
			return mini;
		},
		/** Called when the tab enters or leaves the mini player. */
		setOnMini(changed: () => void) {
			onMini = changed;
		},
		/** Hides the page while the toolbar draws something in its place. */
		setPageShown(shown: boolean) {
			if (!page.isDestroyed() && view.getVisible() !== shown)
				view.setVisible(shown);
		},
		/** Some rows are taller in a narrow tab. */
		setToolbarHeight(height: typeof toolbarHeight) {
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
export type BrowserSurface = ReturnType<typeof createBrowserSurface>;

/**
 * The person picks files for the page in the computer's own dialog. The tedi learns
 * neither their names nor where they are. Null when the tab is not on screen.
 */
export async function pickBrowserFiles(
	surface: Pick<BrowserSurface, "closed" | "visible" | "host">,
	message: string,
	multiple: boolean,
) {
	// A docked tab that was just brought forward appears a moment later.
	for (let tries = 0; tries < 20; tries++) {
		if (surface.closed || surface.visible) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (surface.closed || !surface.visible) return null;
	const picked = await dialog.showOpenDialog(surface.host(), {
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
	/** Tells the person why the page stays where it is. */
	onRefused: (url: string) => void,
	allowExternal = true,
) {
	const guard = (event: Electron.Event, url: string) => {
		// Chromium then asks to open the other app, and the tab asks the person.
		if ((allowExternal && opensAnotherApp(url)) || allowed(url)) return;
		event.preventDefault();
		onRefused(url);
	};
	page.on("will-navigate", guard);
	page.on("will-redirect", (event, url, _inPlace, main) => {
		if (main) guard(event, url);
	});
}
