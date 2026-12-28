import { join } from "node:path";
import { app } from "electron";
import { BrowserPermissions } from "./browser-permissions";

import { isOsPage } from "./navigation";

export const browserPermissions = new BrowserPermissions(() =>
	join(app.getPath("userData"), "browser-permissions.json"),
);

// Only the signed-in OS view supplies the account. Neither the tab, the
// agent socket nor a Settings IPC argument can select a person.
export async function browserPerson(windowState: {
	os?: Electron.WebContentsView;
}) {
	const os = windowState.os?.webContents;
	if (!os || os.isDestroyed() || !isOsPage(os.getURL())) return;
	const url = os.getURL();
	const id = await os
		.executeJavaScriptInIsolatedWorld(102, [
			{
				code: 'document.querySelectorAll("[data-tedix-browser-person]").length===1 && document.querySelector("[data-tedix-browser-person]").getAttribute("data-tedix-browser-person")',
			},
		])
		.catch(() => null);
	if (
		os === windowState.os?.webContents &&
		!os.isDestroyed() &&
		os.getURL() === url &&
		typeof id === "string" &&
		id &&
		id.length <= 200
	)
		return JSON.stringify([new URL(url).origin, id]);
}
