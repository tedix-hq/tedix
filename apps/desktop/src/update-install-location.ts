import { accessSync, constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { app } from "electron";
import { desktopChannel } from "./channel";
import { DOCS_URL } from "./help-menu";

const replacesItself = process.platform === "darwin";
/**
 * On Linux the person installs a package or file they downloaded. It says when a newer
 * one is published and opens the download page; it replaces nothing.
 */
export const downloadsByHand = process.platform === "linux";
export const DOWNLOAD_PAGE = `${DOCS_URL}/download`;

/** The folder `Tedix.app` that this program runs from. */
export function installedBundle(): string {
	return resolve(app.getPath("exe"), "../../..");
}

/** A Mac can open the download before the person has copied the app. */
export function installAdvice(): string | undefined {
	if (process.platform !== "darwin" || !app.isPackaged) return;
	const bundle = installedBundle();
	if (/^\/Volumes\/Tedix[^/]* Installer(?: \d+)?\//.test(bundle))
		return "Quit Tedix, drag it from the installer to Applications, then open it from Applications so updates can work.";
	if (bundle.includes("/AppTranslocation/"))
		return "To get updates, quit Tedix, move the app to Applications in Finder, then open it there.";
}

/** Why this copy cannot replace itself, or nothing when it can. */
export function cannotUpdate(): string | undefined {
	if (!replacesItself && !downloadsByHand)
		return "Updates are only available on macOS and Linux for now.";
	if (desktopChannel === "local")
		return "Rebuild this copy from source to update it.";
	if (!app.isPackaged)
		return "This copy runs from source. Update it with git instead.";
	const advice = installAdvice();
	if (advice) return advice;
	if (downloadsByHand) return undefined;
	const bundle = installedBundle();
	try {
		if (!bundle.endsWith(".app")) throw new Error("Not an app folder");
		accessSync(bundle, constants.W_OK);
		accessSync(dirname(bundle), constants.W_OK);
	} catch {
		return `Tedix cannot replace itself in ${dirname(bundle)}. Move Tedix to your Applications folder and open it from there.`;
	}
	return undefined;
}
