import type { BrowserWindow, WebContents } from "electron";
import { windowState } from "./desktop-window-state";

/** A page may hold up a reload, a closing window or a quit this long. */
const SAVE_MS = 3_000;

/**
 * Let a page save what was typed last into an open file. One without an open
 * file answers at once; one that hangs is not waited for any longer.
 */
export async function saveOpenFiles(
	contents: WebContents | undefined,
): Promise<void> {
	if (!contents || contents.isDestroyed() || contents.isCrashed()) return;
	// A page that was never opened has nothing to save, and would not answer.
	if (!contents.getURL()) return;
	await Promise.race([
		contents
			.executeJavaScript("window.tedixSaveOpenFiles?.()")
			.catch(() => undefined),
		new Promise((done) => setTimeout(done, SAVE_MS)),
	]);
}

export async function reloadSaved(
	contents: WebContents | undefined,
	cached = true,
): Promise<void> {
	await saveOpenFiles(contents);
	if (!contents || contents.isDestroyed()) return;
	if (cached) contents.reload();
	else contents.reloadIgnoringCache();
}

/** A window that goes away for good when closed saves its page first. */
export function saveBeforeClose(window: BrowserWindow): void {
	let saved = false;
	window.on("close", (event) => {
		if (saved || windowState.quitting) return;
		event.preventDefault();
		void saveOpenFiles(window.webContents).then(() => {
			saved = true;
			if (!window.isDestroyed()) window.close();
			// The person may still choose to stay, and close it later.
			setTimeout(() => {
				saved = false;
			}, 1_000);
		});
	});
}
