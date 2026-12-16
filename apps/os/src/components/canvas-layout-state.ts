import {
	type HTMLAttributes,
	type PointerEvent,
	useCallback,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type {
	CanvasWorkpieceSelection,
	CanvasMobilePane,
} from "@/lib/canvas-search";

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

export function subscribeCanvasWidth(onChange: () => void) {
	window.addEventListener("resize", onChange);
	return () => window.removeEventListener("resize", onChange);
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
	return Math.max(
		CANVAS_PANEL_WIDTH_MIN,
		Math.min(CANVAS_PANEL_WIDTH_MAX, viewportMax, Math.round(width)),
	);
}

export function useCanvasPanelLayout({
	narrow,
	focusMode,
	stageOpen,
	stagePreviewOpen,
	chatCollapsed,
	mobilePane,
	workspaceId,
	outputsPanelExpanded,
}: {
	narrow: boolean;
	focusMode: boolean;
	stageOpen: boolean;
	stagePreviewOpen: boolean;
	chatCollapsed: boolean;
	mobilePane: CanvasMobilePane;
	workspaceId: string | null;
	outputsPanelExpanded: boolean;
}) {
	const chatCollapsedActive = chatCollapsed && stageOpen && !stagePreviewOpen;
	const visibleMobilePane = stagePreviewOpen ? "workpiece" : mobilePane;
	const chatHidden = narrow
		? visibleMobilePane !== "chat"
		: chatCollapsedActive;
	const viewportWidth = useSyncExternalStore(
		subscribeCanvasWidth,
		() => window.innerWidth,
	);
	const filesVisible =
		workspaceId !== null && outputsPanelExpanded && !narrow && !focusMode;
	const filesPanel = useCanvasPanelResize({
		storageKey: CANVAS_FILES_WIDTH_KEY,
		defaultWidth: CANVAS_FILES_WIDTH_DEFAULT,
		minWidth: CANVAS_FILES_WIDTH_MIN,
		maxWidth: Math.max(
			CANVAS_FILES_WIDTH_MIN,
			Math.min(
				CANVAS_FILES_WIDTH_MAX,
				viewportWidth - CANVAS_CHAT_AND_DIVIDER_WIDTH - CANVAS_PANEL_WIDTH_MIN,
			),
		),
		visible: filesVisible,
	});
	const sidePanel = useCanvasPanelResize({
		storageKey: CANVAS_PANEL_WIDTH_KEY,
		defaultWidth: CANVAS_PANEL_WIDTH_DEFAULT,
		minWidth: CANVAS_PANEL_WIDTH_MIN,
		maxWidth: clampCanvasPanelWidth(
			CANVAS_PANEL_WIDTH_MAX,
			viewportWidth,
			filesVisible
				? Math.max(
						CANVAS_CHAT_MIN_WIDTH,
						CANVAS_CHAT_AND_DIVIDER_WIDTH + filesPanel.width,
					)
				: CANVAS_CHAT_MIN_WIDTH,
		),
		visible: stageOpen && !chatCollapsedActive && !narrow && !focusMode,
	});
	const resizingPanel = sidePanel.dragging || filesPanel.dragging;
	return {
		chatCollapsedActive,
		visibleMobilePane,
		chatHidden,
		filesVisible,
		filesPanel,
		sidePanel,
		resizingPanel,
	};
}

/**
 * The chat-only layout of a workspace that has no document yet — the Workshop
 * "first message" experience: the thread fills the workbench and the stage is
 * not there until something arrives to show in it. An explicit URL choice
 * (`workpiece` or `pane`) and an unresolved `?workpiece=` both opt out, since
 * each names something the stage must say.
 */
export function isCanvasSimpleMode(input: {
	documentsLoaded: boolean;
	documentCount: number;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedPane: CanvasMobilePane | undefined;
	unresolvedWorkpiece: CanvasWorkpieceSelection | null;
}): boolean {
	return (
		input.documentsLoaded &&
		input.documentCount === 0 &&
		input.requestedDoc === null &&
		input.requestedPane === undefined &&
		input.unresolvedWorkpiece === null
	);
}

export const WORKSPACE_CHAT_PANE_ID = "workspace-chat-pane";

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
 * the time ("" for none), so a reload stays closed while a link to a
 * different item opens the pane.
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

/** How long the item pane takes to open or close; matches canvas-page.css. */
const CANVAS_STAGE_MOTION_MS = 200;

/**
 * When a closed pane drops its last tab: a little after the motion, so the
 * work of unmounting the item cannot stall the final frames.
 */
export const CANVAS_STAGE_CLOSE_SETTLE_MS = CANVAS_STAGE_MOTION_MS + 100;

const CANVAS_NARROW_QUERY = "(max-width: 959px)";
/** The phone line canvas-page.css draws its single-row item bar at. */
export const CANVAS_PHONE_QUERY = "(max-width: 639px)";

export function useCanvasMediaQuery(media: string): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const query = window.matchMedia?.(media);
			query?.addEventListener("change", onChange);
			return () => query?.removeEventListener("change", onChange);
		},
		[media],
	);
	return useSyncExternalStore(
		subscribe,
		() => window.matchMedia?.(media).matches ?? false,
	);
}

/** A phone-width screen shows one pane at a time from the bottom switcher. */
export function useCanvasNarrow(): boolean {
	return useCanvasMediaQuery(CANVAS_NARROW_QUERY);
}

export function canvasMotionReduced(): boolean {
	return (
		document.documentElement.dataset.motion === "reduced" ||
		(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false)
	);
}

function restoreCanvasPanelWidth(
	storage: Pick<Storage, "getItem">,
	key = CANVAS_PANEL_WIDTH_KEY,
	defaultWidth = CANVAS_PANEL_WIDTH_DEFAULT,
): number {
	try {
		const stored = Number(storage.getItem(key));
		return Number.isFinite(stored) && stored > 0 ? stored : defaultWidth;
	} catch {
		return defaultWidth;
	}
}

export function useCanvasPanelResize({
	storageKey,
	defaultWidth,
	minWidth,
	maxWidth,
	visible,
}: {
	storageKey: string;
	defaultWidth: number;
	minWidth: number;
	maxWidth: number;
	visible: boolean;
}) {
	const [preferredWidth, setPreferredWidth] = useState(() =>
		restoreCanvasPanelWidth(window.localStorage, storageKey, defaultWidth),
	);
	const [dragging, setDragging] = useState(false);
	const drag = useRef<{
		id: number;
		x: number;
		start: number;
		width: number;
	} | null>(null);
	const clamp = (value: number) =>
		Math.max(minWidth, Math.min(maxWidth, Math.round(value)));
	const width = clamp(preferredWidth);

	const persistWidth = (value: number) => {
		const next = clamp(value);
		setPreferredWidth(next);
		try {
			window.localStorage.setItem(storageKey, String(next));
		} catch {
			// Resizing still works with browser storage disabled.
		}
	};

	const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
		if (!drag.current || drag.current.id !== event.pointerId) return;
		const next = drag.current.width;
		drag.current = null;
		setDragging(false);
		persistWidth(next);
	};

	const separator = {
		"aria-hidden": !visible || undefined,
		"aria-orientation": "vertical",
		"aria-valuemax": maxWidth,
		"aria-valuemin": minWidth,
		"aria-valuenow": width,
		"data-dragging": (dragging && visible) || undefined,
		inert: !visible,
		role: "separator",
		tabIndex: visible ? 0 : -1,
		onKeyDown(event) {
			// Both panels are to the right of their divider.
			switch (event.key) {
				case "ArrowLeft":
					persistWidth(width + 24);
					break;
				case "ArrowRight":
					persistWidth(width - 24);
					break;
				case "Home":
					persistWidth(minWidth);
					break;
				case "End":
					persistWidth(maxWidth);
					break;
				default:
					return;
			}
			event.preventDefault();
		},
		onDoubleClick: () => persistWidth(defaultWidth),
		onPointerDown(event) {
			if (event.button !== 0 || drag.current) return;
			drag.current = {
				id: event.pointerId,
				x: event.clientX,
				start: width,
				width,
			};
			try {
				event.currentTarget.setPointerCapture?.(event.pointerId);
			} catch {
				// The pointer can be gone before capture is established.
			}
			setDragging(true);
		},
		onPointerMove(event) {
			const current = drag.current;
			if (!visible || !current || current.id !== event.pointerId) return;
			current.width = clamp(current.start - (event.clientX - current.x));
			setPreferredWidth(current.width);
		},
		onPointerUp: stopDragging,
		onPointerCancel: stopDragging,
		onLostPointerCapture: stopDragging,
	} satisfies HTMLAttributes<HTMLDivElement> & {
		"data-dragging": true | undefined;
	};

	return { width, dragging: dragging && visible, separator };
}

/**
 * What the side panel beside the chat shows. The Overview, Work and Agents
 * open on purpose from the Files rail; otherwise the open item leads. With
 * nothing open the panel has nothing to show and the chat takes the room.
 */
export function canvasColumnView(input: {
	pane: CanvasMobilePane;
	libraryOpen: boolean;
	hasSelection: boolean;
	unresolvedWorkpiece: boolean;
	/** The directory resolved and this workspace is not in it. */
	workspaceMissing: boolean;
}): "work" | "agents" | "library" | "doc" | "missing" | null {
	if (input.workspaceMissing) return "library";
	if (input.pane === "work" || input.pane === "agents") return input.pane;
	if (input.libraryOpen) return "library";
	if (input.hasSelection) return "doc";
	if (input.unresolvedWorkpiece) return "missing";
	return null;
}
