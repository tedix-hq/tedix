import { app, dialog, shell } from "electron";
import { log } from "./log";
import { DOWNLOAD_PAGE } from "./update-install-location";

/** The systems where the app runs `tedix supervise` and keeps its tool current. */
export const runsRunners =
	process.platform === "darwin" || process.platform === "linux";

const display = () => app.commandLine.getSwitchValue("ozone-platform");

/**
 * A docked browser tab is a window that Tedix lays over its slot. Wayland
 * lets no app choose where its windows are, so there it would lie beside it.
 */
export const placesWindows = () =>
	process.platform === "darwin" ||
	(process.platform === "linux" && display() === "x11");

/**
 * Starts the app again under X11 when Linux started it under Wayland. Chromium
 * has chosen by the time this runs, so only the command line can change it.
 * Someone who names a platform there keeps it.
 */
export function restartUnderX11() {
	const { APPDIR, APPIMAGE, DISPLAY } = process.env;
	if (
		process.platform !== "linux" ||
		display() !== "wayland" ||
		!DISPLAY ||
		process.argv.some((arg) => arg.startsWith("--ozone-platform="))
	)
		return;
	app.relaunch({
		args: ["--ozone-platform=x11", ...process.argv.slice(1)],
		// The folder an AppImage runs from is gone once it ends.
		...(APPIMAGE && APPDIR && process.execPath.startsWith(`${APPDIR}/`)
			? { execPath: APPIMAGE }
			: {}),
	});
	app.exit(0);
}

/**
 * True when Linux started the installed app without Chromium's sandbox. The
 * AppImage's own launcher adds `--no-sandbox` where the system refuses user
 * namespaces, as Ubuntu 24.04 does for a program without an AppArmor profile.
 */
export const withoutSandbox = () =>
	process.platform === "linux" &&
	app.isPackaged &&
	app.commandLine.hasSwitch("no-sandbox");

/** Says why Tedix opens no page without the sandbox, and ends the app. */
export async function refuseWithoutSandbox(): Promise<void> {
	await app.whenReady();
	log("start: refused, the web page sandbox is off");
	const { response } = await dialog.showMessageBox({
		type: "error",
		title: "Tedix",
		message: "Tedix can’t open web pages safely on this computer",
		detail:
			"This computer blocks the sandbox that keeps web pages away from your files, so Tedix did not start.\n\nOn Ubuntu or Debian, install the .deb file from the download page. It allows the sandbox for Tedix.\n\nOn another system, allow unprivileged user namespaces, then open Tedix again. If you added --no-sandbox yourself, leave it out.",
		buttons: ["Open download page", "Quit"],
		defaultId: 0,
		cancelId: 1,
	});
	if (response === 0) await shell.openExternal(DOWNLOAD_PAGE);
	app.exit(1);
}
