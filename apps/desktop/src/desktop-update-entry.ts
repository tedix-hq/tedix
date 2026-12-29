import { ipcMain, type WebContentsView } from "electron";
import type { UpdateView } from "./api";
import { windowState } from "./desktop-window-state";
import { log } from "./log";

const macLauncher = process.platform === "darwin";
/** The page's sidebar takes 200 ms to open or close. */
const SIDEBAR_MOVE_MS = 300;
const SIDEBAR_CHANGE = `new Promise((resolve) => {
	const sidebar = document.querySelector('[data-sidebar="sidebar"]:not([data-mobile])');
	if (!sidebar) return resolve(false);
	// A re-render that writes the same state is not a move.
	const observer = new MutationObserver((changes) => {
		if (changes.every((change) => change.oldValue === sidebar.getAttribute("data-state"))) return;
		observer.disconnect();
		resolve(true);
	});
	observer.observe(sidebar, { attributes: true, attributeOldValue: true, attributeFilter: ["data-state"] });
	// A new page replaces the sidebar; the next watch finds the new one.
	setTimeout(() => {
		observer.disconnect();
		resolve(false);
	}, 10000);
})`;

export function createUpdateEntry({
	updateView,
	applyUpdate,
	refreshMenu,
	showLocalUpdate,
	publish,
}: {
	updateView: () => UpdateView;
	applyUpdate: () => Promise<void>;
	refreshMenu: () => void;
	showLocalUpdate: (view: UpdateView) => void;
	publish: () => Promise<void>;
}) {
	const overlay: {
		/** Where the Tedix OS page’s sidebar footer is, in the view’s pixels. */
		sidebarSpot: { x: number; y: number; width: number; rail: boolean } | null;
		sidebarMoving: boolean;
		/** Slides fill the page, so nothing of the app may lie on top. */
		presenting: boolean;
		/** How much room the entry’s page asked for. */
		width: number;
		height: number;
	} = {
		sidebarSpot: null,
		sidebarMoving: false,
		presenting: false,
		width: 0,
		height: 0,
	};
	let updateButton: WebContentsView | undefined;
	/** What Settings last heard about updates, so it hears only of changes. */
	let panelUpdate = "";

	/**
	 * The Tedix OS page keeps the space above its account row free while the
	 * entry is there: the app adds the room and finds where it ended up.
	 */
	let roomRule:
		| { key: Promise<string>; zoom: number; room: number }
		| undefined;
	function makeRoom(on: boolean, again = false): void {
		const contents = windowState.os?.webContents;
		if (!contents || contents.isDestroyed()) return;
		const zoom = contents.getZoomFactor();
		const room = macLauncher && updateView().kind !== "hidden" ? 88 : 48;
		if (
			!again &&
			(on ? roomRule?.zoom === zoom && roomRule.room === room : !roomRule)
		)
			return;
		const old = again ? undefined : roomRule;
		roomRule = on
			? {
					zoom,
					room,
					key: contents.insertCSS(
						`[data-sidebar="footer"] { padding-top: ${room / zoom}px !important; }`,
					),
				}
			: undefined;
		void old?.key
			.then((rule) => contents.removeInsertedCSS(rule))
			.catch(() => {});
	}

	async function findSidebar(): Promise<void> {
		const contents = windowState.os?.webContents;
		if (!contents || contents.isDestroyed()) return;
		const shown = macLauncher || updateView().kind !== "hidden";
		makeRoom(shown);
		if (!shown) {
			overlay.sidebarSpot = null;
			return;
		}
		// The page reports CSS pixels, while the native overlay uses window coordinates.
		const zoom = contents.getZoomFactor();
		const found = (await contents
			.executeJavaScript(
				`(() => {
				if (document.fullscreenElement || history.state?.tedixPresent) return "presenting";
				const footer = document.querySelector('[data-sidebar="sidebar"]:not([data-mobile]) [data-sidebar="footer"]');
				const box = footer?.getBoundingClientRect();
				if (!box?.width) return null;
				const style = getComputedStyle(footer);
				const left = parseFloat(style.paddingLeft) || 0;
				const right = parseFloat(style.paddingRight) || 0;
				return {
					x: box.left + left,
					y: box.top,
					width: box.width - left - right,
					rail: footer.closest('[data-sidebar="sidebar"]').getAttribute("data-state") === "collapsed",
				};
			})()`,
			)
			.catch(() => null)) as typeof overlay.sidebarSpot | "presenting";
		if (contents.isDestroyed() || contents.getZoomFactor() !== zoom) return;
		const presenting = found === "presenting";
		if (presenting !== overlay.presenting) {
			overlay.presenting = presenting;
			windowState.layoutMain();
		}
		// The sidebar is where it was once the slides end.
		if (presenting) return;
		const footer = found;
		const spot = footer && {
			x: Math.round(footer.x * zoom),
			y: Math.round(footer.y * zoom),
			width: Math.round(footer.width * zoom),
			rail: footer.rail,
		};
		if (JSON.stringify(spot) === JSON.stringify(overlay.sidebarSpot)) return;
		overlay.sidebarSpot = spot;
		publishUpdate();
	}

	/**
	 * The entry hides from the moment the sidebar opens or closes until it has
	 * settled, so it never sits over the page at its old place.
	 */
	let watchingSidebar = false;
	async function watchSidebar(): Promise<void> {
		const contents = windowState.os?.webContents;
		if (watchingSidebar || !contents || contents.isDestroyed()) return;
		if (!macLauncher && updateView().kind === "hidden") return;
		watchingSidebar = true;
		try {
			if (
				!(await contents.executeJavaScript(SIDEBAR_CHANGE).catch(() => false))
			)
				return;
			overlay.sidebarMoving = true;
			windowState.layoutMain();
			await new Promise((resolve) => setTimeout(resolve, SIDEBAR_MOVE_MS));
			overlay.sidebarMoving = false;
			await findSidebar();
			windowState.layoutMain();
		} finally {
			watchingSidebar = false;
		}
	}

	let findingSidebar = false;
	function publishUpdate(): void {
		refreshMenu();
		const view = updateView();
		showLocalUpdate(view);
		if (view.kind !== "hidden" && !overlay.sidebarSpot && !findingSidebar) {
			findingSidebar = true;
			void findSidebar().finally(() => {
				findingSidebar = false;
			});
		}
		if (`${view.kind}|${view.text}` !== panelUpdate) {
			recordPanelUpdate(view);
			void publish();
		}
		const contents = updateButton?.webContents;
		if (contents && !contents.isDestroyed())
			contents.send("update", updateView());
		windowState.layoutMain();
	}

	function recordPanelUpdate(update: UpdateView): void {
		panelUpdate = `${update.kind}|${update.text}`;
	}

	/** Logs once when the entry shows, and once when something holds it back. */
	let entryNote = "";
	function noteEntry(
		kind: UpdateView["kind"],
		text: string,
		place: UpdateView["place"],
		held: string,
	): void {
		const note =
			kind === "hidden"
				? ""
				: held
					? `held back while ${held}`
					: `shown (${kind === "working" ? text.replace(/\s*\d+%$/, "") : text}, ${place})`;
		if (note === entryNote) return;
		entryNote = note;
		if (note) log(`update: entry ${note}`);
	}

	function registerHandlers(): void {
		// Only the update entry's own page may ask for an update.
		const fromUpdateButton = (event: { sender: Electron.WebContents }) =>
			event.sender === updateButton?.webContents;
		ipcMain.handle("update-apply", (event) => {
			if (!fromUpdateButton(event)) throw new Error("Not allowed");
			void applyUpdate();
		});
		ipcMain.handle("update-size", (event, width: unknown, height: unknown) => {
			if (!fromUpdateButton(event)) throw new Error("Not allowed");
			overlay.width = Math.max(0, Math.min(Number(width) || 0, 440));
			overlay.height = Math.max(0, Math.min(Number(height) || 0, 320));
			windowState.layoutMain();
		});
		ipcMain.on("update-ready", (event) => {
			if (fromUpdateButton(event)) publishUpdate();
		});
	}

	return {
		findSidebar,
		noteEntry,
		overlay,
		publishUpdate,
		recordPanelUpdate,
		registerHandlers,
		restoreSidebarRoom() {
			if (roomRule) makeRoom(true, true);
		},
		setUpdateButton(button: WebContentsView) {
			updateButton = button;
		},
		watchSidebar,
	};
}
