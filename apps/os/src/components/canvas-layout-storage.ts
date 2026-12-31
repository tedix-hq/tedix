export const CANVAS_PANEL_WIDTH_KEY = "tedix-os:canvas-panel-width";
export const CANVAS_PANEL_WIDTH_MIN = 360;
export const CANVAS_PANEL_WIDTH_MAX = 1200;
export const CANVAS_PANEL_WIDTH_DEFAULT = 560;
/**
 * The chat can never be squeezed out: whatever the persisted or dragged panel
 * width, at least this much of the viewport stays with the chat and the Files
 * rail.
 */
export const CANVAS_CHAT_MIN_WIDTH = 400;
export const CANVAS_FILES_WIDTH_KEY = "tedix-os:canvas-files-width";
export const CANVAS_FILES_WIDTH_MIN = 180;
export const CANVAS_FILES_WIDTH_MAX = 480;
export const CANVAS_FILES_WIDTH_DEFAULT = 240;
// Match the chat's CSS floor and leave one pixel for its divider.
export const CANVAS_CHAT_AND_DIVIDER_WIDTH = 321;

export function clampCanvasWidth(
	width: number,
	minWidth: number,
	maxWidth: number,
): number {
	return Math.max(minWidth, Math.min(maxWidth, Math.round(width)));
}

export function clampCanvasPanelWidth(
	width: number,
	viewportWidth: number = typeof window === "undefined"
		? Number.POSITIVE_INFINITY
		: window.innerWidth,
	reservedWidth = CANVAS_CHAT_MIN_WIDTH,
): number {
	const viewportMax = Math.max(
		CANVAS_PANEL_WIDTH_MIN,
		viewportWidth - reservedWidth,
	);
	return clampCanvasWidth(
		width,
		CANVAS_PANEL_WIDTH_MIN,
		Math.min(CANVAS_PANEL_WIDTH_MAX, viewportMax),
	);
}

export function restoreCanvasPanelWidth(
	storage: Pick<Storage, "getItem">,
	key: string,
	defaultWidth: number,
): number {
	try {
		const stored = Number(storage.getItem(key));
		return Number.isFinite(stored) && stored > 0 ? stored : defaultWidth;
	} catch {
		return defaultWidth;
	}
}

export function persistCanvasPanelWidth(key: string, width: number) {
	try {
		window.localStorage.setItem(key, String(width));
	} catch {
		// Resizing still works with browser storage disabled.
	}
}

/** Whether the person last hid the chat beside an open item; remembered per browser. */
const CANVAS_CHAT_COLLAPSED_KEY = "tedix-os:canvas-chat-collapsed";

export function restoreCanvasChatCollapsed(
	storage: Pick<Storage, "getItem"> | null,
): boolean {
	try {
		return storage?.getItem(CANVAS_CHAT_COLLAPSED_KEY) === "true";
	} catch {
		return false;
	}
}

export function persistCanvasChatCollapsed(
	storage: Pick<Storage, "setItem"> | null,
	collapsed: boolean,
) {
	try {
		storage?.setItem(CANVAS_CHAT_COLLAPSED_KEY, String(collapsed));
	} catch {
		// Remembering the chat's fold is a convenience; the toggle still works.
	}
}

/**
 * Whether the person closed the item pane in this workspace; remembered per
 * workspace and browser. The stored value is the item that was selected at
 * the time ("" for none), so a reload stays closed while a link that asks
 * for an item (`pane=workpiece`) opens the pane.
 */
export const CANVAS_STAGE_CLOSED_KEY_PREFIX = "tedix-os:canvas-stage-closed:";

/** The item the pane was closed on, or null while the pane is open. */
export function restoreCanvasStageClosed(
	storage: Pick<Storage, "getItem"> | null,
	workspaceId: string,
): string | null {
	try {
		return (
			storage?.getItem(`${CANVAS_STAGE_CLOSED_KEY_PREFIX}${workspaceId}`) ??
			null
		);
	} catch {
		return null;
	}
}

export function persistCanvasStageClosed(
	storage: Pick<Storage, "setItem" | "removeItem"> | null,
	workspaceId: string,
	closedOn: string | null,
) {
	try {
		const key = `${CANVAS_STAGE_CLOSED_KEY_PREFIX}${workspaceId}`;
		if (closedOn === null) storage?.removeItem(key);
		else storage?.setItem(key, closedOn);
	} catch {
		// Remembering the pane is a convenience; Close and open still work.
	}
}
