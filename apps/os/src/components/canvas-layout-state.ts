import {
	type HTMLAttributes,
	type PointerEvent,
	useCallback,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	isSidePanelView,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type SidePanelView,
} from "@/lib/canvas-search";

import {
	CANVAS_CHAT_AND_DIVIDER_WIDTH,
	CANVAS_CHAT_MIN_WIDTH,
	CANVAS_FILES_WIDTH_DEFAULT,
	CANVAS_FILES_WIDTH_KEY,
	CANVAS_FILES_WIDTH_MAX,
	CANVAS_FILES_WIDTH_MIN,
	CANVAS_PANEL_WIDTH_DEFAULT,
	CANVAS_PANEL_WIDTH_KEY,
	CANVAS_PANEL_WIDTH_MAX,
	CANVAS_PANEL_WIDTH_MIN,
	clampCanvasPanelWidth,
	clampCanvasWidth,
	persistCanvasPanelWidth,
	restoreCanvasPanelWidth,
} from "./canvas-layout-storage";

export {
	persistCanvasChatCollapsed,
	persistCanvasStageClosed,
	restoreCanvasChatCollapsed,
	restoreCanvasStageClosed,
} from "./canvas-layout-storage";

export const WORKSPACE_WORKBENCH_ID = "workspace-workbench";

/**
 * The room the chat, side panel and Files share. It is narrower than the
 * window by the main sidebar, and changes when that opens or closes.
 */
function subscribeWorkbenchWidth(onChange: () => void) {
	const workbench = document.getElementById(WORKSPACE_WORKBENCH_ID);
	const sizes = workbench ? new ResizeObserver(onChange) : null;
	if (workbench) sizes?.observe(workbench);
	window.addEventListener("resize", onChange);
	return () => {
		sizes?.disconnect();
		window.removeEventListener("resize", onChange);
	};
}

function workbenchWidth() {
	return (
		document.getElementById(WORKSPACE_WORKBENCH_ID)?.clientWidth ||
		window.innerWidth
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
	const roomWidth = useSyncExternalStore(
		subscribeWorkbenchWidth,
		workbenchWidth,
	);
	const filesVisible =
		workspaceId !== null && outputsPanelExpanded && !narrow && !focusMode;
	const sidePanelVisible =
		stageOpen && !chatCollapsedActive && !narrow && !focusMode;
	// Too little room for Files beside the chat and the side panel: Files lies
	// over the side panel at its own width, as the side panel covers a chat.
	const filesCover =
		filesVisible &&
		sidePanelVisible &&
		roomWidth <
			CANVAS_CHAT_AND_DIVIDER_WIDTH +
				CANVAS_PANEL_WIDTH_MIN +
				CANVAS_FILES_WIDTH_MIN;
	const filesPanel = useCanvasPanelResize({
		storageKey: CANVAS_FILES_WIDTH_KEY,
		defaultWidth: CANVAS_FILES_WIDTH_DEFAULT,
		minWidth: CANVAS_FILES_WIDTH_MIN,
		maxWidth: Math.max(
			CANVAS_FILES_WIDTH_MIN,
			Math.min(
				CANVAS_FILES_WIDTH_MAX,
				roomWidth -
					CANVAS_CHAT_AND_DIVIDER_WIDTH -
					(filesCover ? 0 : CANVAS_PANEL_WIDTH_MIN),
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
			roomWidth,
			filesVisible && !filesCover
				? Math.max(
						CANVAS_CHAT_MIN_WIDTH,
						CANVAS_CHAT_AND_DIVIDER_WIDTH + filesPanel.width,
					)
				: CANVAS_CHAT_MIN_WIDTH,
		),
		visible: sidePanelVisible,
	});
	const resizingPanel = sidePanel.dragging || filesPanel.dragging;
	return {
		chatCollapsedActive,
		visibleMobilePane,
		chatHidden,
		filesVisible,
		filesCover,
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
	const clamp = (value: number) => clampCanvasWidth(value, minWidth, maxWidth);
	const width = clamp(preferredWidth);

	const persistWidth = (value: number) => {
		const next = clamp(value);
		setPreferredWidth(next);
		persistCanvasPanelWidth(storageKey, next);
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
 * open on purpose from the Files rail, the live browser and a side chat from
 * the chat or their tab; otherwise the open item leads. With nothing open the
 * panel has nothing to show and the chat takes the room.
 */
export function canvasColumnView(input: {
	pane: CanvasMobilePane;
	/** The Browser and Side chat tabs that are open now. */
	panelTabs: readonly SidePanelView[];
	libraryOpen: boolean;
	hasSelection: boolean;
	unresolvedWorkpiece: boolean;
	/** The directory resolved and this workspace is not in it. */
	workspaceMissing: boolean;
}): SidePanelView | "work" | "agents" | "library" | "doc" | "missing" | null {
	if (input.workspaceMissing) return "library";
	if (input.pane === "work" || input.pane === "agents") return input.pane;
	if (isSidePanelView(input.pane) && input.panelTabs.includes(input.pane))
		return input.pane;
	if (input.libraryOpen) return "library";
	if (input.hasSelection) return "doc";
	if (input.unresolvedWorkpiece) return "missing";
	return null;
}
