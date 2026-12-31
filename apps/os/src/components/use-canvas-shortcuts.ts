import {
	useCallback,
	useEffect,
	useEffectEvent,
	useRef,
	useState,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import type {
	CanvasSearch,
	CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import {
	focusWorkspaceFocusModeControl,
	hasOpenOverlay,
	isTypingTarget,
	shouldIgnoreEscapeShortcut,
} from "./canvas-focus";

export function useCanvasShortcuts({
	canvasSearch,
	writeCanvasSearch,
	focusMode,
	setFocusMode,
	stageContentRef,
}: {
	canvasSearch: CanvasSearch;
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	focusMode: boolean;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	stageContentRef: RefObject<HTMLDivElement | null>;
}) {
	// The workspace opens its own command palette, with workspace commands and
	// Focus-mode focus restore. It listens on document so it runs before the
	// OS shell's window listener, which skips events already handled here.
	const [paletteOpener, setPaletteOpener] = useState<HTMLElement | null>();
	const paletteOpen = paletteOpener !== undefined;
	const openPalette = (trigger: HTMLElement) => setPaletteOpener(trigger);
	const closePalette = () => setPaletteOpener(undefined);
	const paletteReturnFocusRef = useRef<HTMLElement | null>(undefined);
	useEffect(() => {
		const togglePalette = (event: KeyboardEvent) => {
			if (event.isComposing) return;
			const key = event.key.toLowerCase();
			if (
				!event.defaultPrevented &&
				!event.altKey &&
				!event.shiftKey &&
				(event.metaKey || event.ctrlKey) &&
				(key === "k" || key === "p")
			) {
				event.preventDefault();
				if (event.repeat) return;
				const focused = document.activeElement;
				const opener = focused instanceof HTMLElement ? focused : null;
				setPaletteOpener((current) =>
					current === undefined ? opener : undefined,
				);
			}
		};
		document.addEventListener("keydown", togglePalette);
		return () => document.removeEventListener("keydown", togglePalette);
	}, []);

	useEffect(() => {
		if (paletteOpener !== undefined) {
			paletteReturnFocusRef.current = paletteOpener;
			return;
		}
		const preferred = paletteReturnFocusRef.current;
		if (preferred === undefined) return;
		paletteReturnFocusRef.current = undefined;
		if (!focusMode) return;
		const restore = () => {
			if (hasOpenOverlay()) return;
			focusWorkspaceFocusModeControl(stageContentRef.current, preferred);
		};
		restore();
		const frame = window.requestAnimationFrame(() => {
			if (
				document.activeElement === null ||
				document.activeElement === document.body ||
				document.activeElement === document.documentElement ||
				!stageContentRef.current?.contains(document.activeElement)
			) {
				restore();
			}
		});
		return () => window.cancelAnimationFrame(frame);
	}, [focusMode, paletteOpener, stageContentRef]);

	const leaveFocusMode = useCallback(() => {
		setFocusMode(false);
		writeCanvasSearch({ ...canvasSearch, focus: undefined });
	}, [canvasSearch, setFocusMode, writeCanvasSearch]);
	useEffect(() => {
		if (!focusMode || paletteOpen) return;
		const exitFocus = (event: KeyboardEvent) => {
			if (shouldIgnoreEscapeShortcut(event)) return;
			leaveFocusMode();
		};
		window.addEventListener("keydown", exitFocus);
		return () => window.removeEventListener("keydown", exitFocus);
	}, [focusMode, leaveFocusMode, paletteOpen]);

	return {
		paletteOpen,
		paletteOpener,
		openPalette,
		closePalette,
		leaveFocusMode,
	};
}

export function useCanvasStageEscape(
	escClosesPanel: boolean,
	closeStage: () => void,
) {
	const closeStageRef = useRef(closeStage);
	useEffect(() => {
		closeStageRef.current = closeStage;
	});
	// Esc closes the side panel on a wide screen, unless a field, an editor or
	// an open menu or dialog is what the key is for. Focus has its own Esc.
	useEffect(() => {
		if (!escClosesPanel) return;
		const closeOnEscape = (event: KeyboardEvent) => {
			if (shouldIgnoreEscapeShortcut(event)) return;
			closeStageRef.current();
		};
		window.addEventListener("keydown", closeOnEscape);
		return () => window.removeEventListener("keydown", closeOnEscape);
	}, [escClosesPanel]);
}

export function useCanvasTabShortcuts({
	workspaceId,
	paletteOpen,
	togglePalettePane,
	narrow,
	stageOpen,
	reopenCandidate,
	pendingCloseRef,
	reopenCanvasTab,
	openedDocs,
	selectAdjacentCanvasTab,
	closeShownTab,
	selectCanvasTabAt,
}: {
	workspaceId: string | null;
	paletteOpen: boolean;
	togglePalettePane: (pane: "chat" | "files") => void;
	narrow: boolean;
	stageOpen: boolean;
	reopenCandidate: CanvasWorkpieceSelection | undefined;
	pendingCloseRef: RefObject<{ key: string } | null>;
	reopenCanvasTab: () => void;
	openedDocs: CanvasWorkpieceSelection[];
	selectAdjacentCanvasTab: (direction: -1 | 1) => void;
	closeShownTab: (() => void) | undefined;
	selectCanvasTabAt: (index: number) => void;
}) {
	const onWorkspaceShortcut = useEffectEvent((event: KeyboardEvent) => {
		if (
			!workspaceId ||
			paletteOpen ||
			event.defaultPrevented ||
			event.isComposing ||
			event.metaKey === event.ctrlKey
		)
			return;
		const key = event.key.toLowerCase();
		let run: (() => void) | undefined;
		if (
			!event.shiftKey &&
			(key === "b" || event.code === "KeyB") &&
			(event.altKey || !isTypingTarget(event.target))
		) {
			if (!event.altKey) run = () => togglePalettePane("files");
			else if (narrow || stageOpen) run = () => togglePalettePane("chat");
		} else if (!event.altKey && event.shiftKey) {
			if (key === "t" && (reopenCandidate || pendingCloseRef.current))
				run = reopenCanvasTab;
			if (openedDocs.length > 1) {
				if (event.code === "BracketLeft" || key === "[" || key === "{")
					run = () => selectAdjacentCanvasTab(-1);
				if (event.code === "BracketRight" || key === "]" || key === "}")
					run = () => selectAdjacentCanvasTab(1);
			}
		} else if (!event.altKey && !event.shiftKey) {
			if (key === "w") run = closeShownTab;
			if (/^[1-9]$/.test(key) && openedDocs[Number(key) - 1])
				run = () => selectCanvasTabAt(Number(key) - 1);
		}
		if (!run || hasOpenOverlay()) return;
		event.preventDefault();
		if (!event.repeat) run();
	});
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => onWorkspaceShortcut(event);
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
}
