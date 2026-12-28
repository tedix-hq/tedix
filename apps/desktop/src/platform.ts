import { app } from "electron";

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
