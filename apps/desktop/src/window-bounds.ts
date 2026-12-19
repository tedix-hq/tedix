import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, type BrowserWindow, type Rectangle, screen } from "electron";
import { log } from "./log";

/**
 * The main window's size and place, kept in the app's data folder (each copy
 * has its own, so the copy run from source never moves the installed one).
 */
export const windowFile = () => join(app.getPath("userData"), "window.json");

export function saveBounds(window: BrowserWindow): void {
	if (window.isDestroyed() || !window.isVisible() || window.isFullScreen())
		return;
	try {
		writeFileSync(windowFile(), JSON.stringify(window.getNormalBounds()));
	} catch (error) {
		log(`window: size not kept (${(error as Error).message})`);
	}
}

/** The last size and place, when they still fit on a screen that is connected now. */
export function savedBounds(): Rectangle | undefined {
	let saved: Partial<Rectangle>;
	try {
		saved = JSON.parse(readFileSync(windowFile(), "utf8")) as Rectangle;
	} catch {
		return undefined;
	}
	const { x, y, width, height } = saved;
	if (![x, y, width, height].every((part) => Number.isFinite(part)))
		return undefined;
	const bounds = { x: x!, y: y!, width: width!, height: height! };
	// The title bar must be on a screen, or the window could not be moved back.
	const onScreen = screen.getAllDisplays().some(({ workArea }) => {
		const left = Math.max(bounds.x, workArea.x);
		const right = Math.min(
			bounds.x + bounds.width,
			workArea.x + workArea.width,
		);
		return (
			right - left >= 100 &&
			bounds.y >= workArea.y &&
			bounds.y + 40 <= workArea.y + workArea.height
		);
	});
	return onScreen ? bounds : undefined;
}

/** A first window: most of the screen it opens on, capped, centred. */
export function defaultBounds(): Rectangle {
	const { workArea } = screen.getDisplayNearestPoint(
		screen.getCursorScreenPoint(),
	);
	const width = Math.min(
		workArea.width,
		Math.max(1100, Math.min(Math.round(workArea.width * 0.8), 1680)),
	);
	const height = Math.min(
		workArea.height,
		Math.max(720, Math.min(Math.round(workArea.height * 0.85), 1100)),
	);
	return {
		x: workArea.x + Math.round((workArea.width - width) / 2),
		y: workArea.y + Math.round((workArea.height - height) / 2),
		width,
		height,
	};
}
