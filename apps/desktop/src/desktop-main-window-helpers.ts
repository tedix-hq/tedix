import { BrowserWindow, type WebContents, WebContentsView } from "electron";
import { desktopName } from "./channel";
import { windowState } from "./desktop-window-state";
import { defaultBounds, saveBounds, savedBounds } from "./window-bounds";

export function createMainWindowShell(
	checkOnFocus: () => void,
	updateDock: () => void,
): BrowserWindow {
	const window = new BrowserWindow({
		...(savedBounds() ?? defaultBounds()),
		show: false,
		minWidth: 720,
		minHeight: 520,
		title: desktopName,
		titleBarStyle: "hiddenInset",
		// A docked browser tab is its own window; coming back takes no extra click.
		acceptFirstMouse: true,
		// Centres the buttons in the page's 56 px top bar.
		trafficLightPosition: { x: 20, y: 20 },
		backgroundColor:
			windowState.restoring && !windowState.restoring.dark
				? "#fafafa"
				: "#0a0a0a",
	});
	windowState.mainWindow = window;
	window.on("focus", () => {
		checkOnFocus();
	});

	// Save bounds as they change: an update or quit can end the app before close.
	const keepBounds = () => saveBounds(window);
	window.on("resized", keepBounds);
	window.on("moved", keepBounds);
	// Closing the window leaves Tedix and its runners in the menu bar.
	window.on("close", (event) => {
		keepBounds();
		if (windowState.quitting) return;
		event.preventDefault();
		if (window.isFullScreen()) {
			window.once("leave-full-screen", () => window.hide());
			window.setFullScreen(false);
		} else window.hide();
	});
	window.on("hide", updateDock);
	return window;
}

export function attachMainOsView(window: BrowserWindow): WebContentsView {
	const view = new WebContentsView({
		// Only app-owned pages get the desktop preload.
		webPreferences: {
			partition: "persist:tedix-os",
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	windowState.os = view;
	window.contentView.addChildView(view);
	if (process.platform === "darwin") {
		window.on("swipe", (_event, direction) => {
			if (view.webContents.isDestroyed()) return;
			const history = view.webContents.navigationHistory;
			if (direction === "left" && history.canGoBack()) history.goBack();
			if (direction === "right" && history.canGoForward()) history.goForward();
		});
	}
	return view;
}

export function guardLocalViewNavigation(contents: WebContents): void {
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
}
