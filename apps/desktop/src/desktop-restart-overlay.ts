import { join } from "node:path";
import { type WebPreferences, WebContentsView } from "electron";
import { windowState } from "./desktop-window-state";

/**
 * Covers the main window with "Restarting Tedix…" while an update restarts
 * the app and on the next launch until its page loads.
 */
export function createRestartOverlay(root: string, localPage: WebPreferences) {
	let restartingView: WebContentsView | undefined;
	let restarted = () => {};
	/** Settles once the start after an update shows its page again. */
	const pageBack = new Promise<void>((settle) => {
		restarted = settle;
	});

	/** Settles once the screen has painted, or after a second at most. */
	function showRestarting(dark: boolean): Promise<void> {
		const window = windowState.mainWindow;
		if (!window || window.isDestroyed() || restartingView)
			return Promise.resolve();
		const view = new WebContentsView({ webPreferences: localPage });
		restartingView = view;
		view.setBackgroundColor(dark ? "#0b0b0c" : "#fafafa");
		view.webContents.on("will-navigate", (event) => event.preventDefault());
		const { width, height } = window.getContentBounds();
		view.setBounds({ x: 0, y: 0, width, height });
		window.contentView.addChildView(view);
		const painted = new Promise<void>((done) => {
			view.webContents.once("did-finish-load", () => setTimeout(done, 100));
			setTimeout(done, 1000);
		});
		void view.webContents.loadFile(
			join(root, "restarting.html"),
			dark ? { hash: "dark" } : {},
		);
		return painted;
	}

	function hideRestarting(): void {
		restarted();
		const view = restartingView;
		restartingView = undefined;
		if (!view) return;
		if (windowState.mainWindow && !windowState.mainWindow.isDestroyed())
			windowState.mainWindow.contentView.removeChildView(view);
		view.webContents.close();
	}

	return {
		get view() {
			return restartingView;
		},
		showRestarting,
		hideRestarting,
		pageBack,
	};
}
