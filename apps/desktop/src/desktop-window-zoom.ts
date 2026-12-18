import {
	type BaseWindow,
	BrowserWindow,
	type MenuItemConstructorOptions,
	WebContentsView,
} from "electron";
import { windowState } from "./desktop-window-state";

export function windowZoomItems({
	getInputBar,
	getQuestionWindow,
	findSidebar,
}: {
	getInputBar: () => BrowserWindow | undefined;
	getQuestionWindow: () => BrowserWindow | undefined;
	findSidebar: () => Promise<void>;
}): MenuItemConstructorOptions[] {
	function zoomWindow(window: BaseWindow | undefined, step: number): void {
		if (!(window instanceof BrowserWindow) || window.isDestroyed()) return;
		if (window === getInputBar() || window === getQuestionWindow()) return;
		const main = window === windowState.mainWindow;
		// The main window has a native update overlay. The local window can host a workspace view.
		const view = main
			? windowState.os
			: window.contentView.children.findLast(
					(child): child is WebContentsView =>
						child instanceof WebContentsView && child.getVisible(),
				);
		const contents = view?.webContents ?? window.webContents;
		if (contents.isDestroyed()) return;
		// Local file pages otherwise share zoom with the update overlay and dialogs.
		if (!main) contents.setZoomMode("isolated");
		const level = step === 0 ? 0 : contents.getZoomLevel() + step;
		contents.setZoomLevel(level);
		if (!main) return;
		if (
			windowState.settingsView &&
			!windowState.settingsView.webContents.isDestroyed()
		)
			windowState.settingsView.webContents.setZoomLevel(level);
		void findSidebar();
	}

	const item = (
		label: string,
		accelerator: string,
		step: number,
		visible = true,
	): MenuItemConstructorOptions => ({
		label,
		accelerator: `CmdOrCtrl+${accelerator}`,
		visible,
		acceleratorWorksWhenHidden: true,
		click: (_item, focused) => zoomWindow(focused, step),
	});
	return [
		item("Actual Size", "0", 0),
		item("Zoom In", "=", 0.5),
		item("Zoom Out", "-", -0.5),
		item("Zoom In", "Plus", 0.5, false),
		...(process.platform === "darwin"
			? [item("Zoom In", "Shift+=", 0.5, false)]
			: []),
		item("Actual Size", "num0", 0, false),
		item("Zoom In", "numadd", 0.5, false),
		item("Zoom Out", "numsub", -0.5, false),
	];
}
