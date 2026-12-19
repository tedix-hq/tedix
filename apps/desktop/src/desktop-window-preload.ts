import { join } from "node:path";
import type {
	BrowserWindow,
	IpcMainInvokeEvent,
	WebPreferences,
} from "electron";
import { windowState } from "./desktop-window-state";

/** The app's own pages get the preload; the main Tedix OS page never does. */
export function localPagePreferences(root: string): WebPreferences {
	return {
		preload: join(root, "out/preload.cjs"),
		contextIsolation: true,
		nodeIntegration: false,
		sandbox: true,
	};
}

/** Resolves IPC from either Settings or Set up this Mac to its owning window. */
export function fromLocalPage(event: IpcMainInvokeEvent): BrowserWindow {
	if (
		windowState.settingsView &&
		event.sender === windowState.settingsView.webContents &&
		windowState.mainWindow
	)
		return windowState.mainWindow;
	const local = windowState.localSettings;
	if (local && !local.isDestroyed() && event.sender === local.webContents)
		return local;
	const window = windowState.setupWindow;
	if (!window || window.isDestroyed() || event.sender !== window.webContents)
		throw new Error("Not allowed");
	return window;
}
