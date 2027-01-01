import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";

type CompositionAwareKeyboardEvent = {
	nativeEvent: Pick<KeyboardEvent, "isComposing" | "keyCode">;
};

/**
 * Keep commit-on-key actions inert while an input method editor owns the
 * event. The rule itself is shared with the embedded widget; this adapter only
 * unwraps React's synthetic event to the signal the shared predicate takes.
 */
export function isImeComposing(event: CompositionAwareKeyboardEvent): boolean {
	return isImeComposingKey(event.nativeEvent);
}

export function usesAppleKeyboard(): boolean {
	return /Mac|iPhone|iPad/.test(navigator.platform);
}

export function workspaceShortcutLabel(keys: string): string {
	return usesAppleKeyboard()
		? `⌘${keys.replaceAll("Shift+", "⇧").replaceAll("Alt+", "⌥")}`
		: `Ctrl+${keys}`;
}

// Only text-entry inputs: a focused checkbox, radio, range or button input
// takes no typing, so it must not switch page shortcuts off.
const EDITABLE_SELECTOR =
	"input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=reset], [type=image], [type=file], [type=color], [type=hidden]), textarea, select,[contenteditable]:not([contenteditable=false]), [role=textbox], [role=searchbox], [role=combobox]";

/**
 * True when a key belongs to text entry, so page shortcuts leave it alone.
 * Walks `composedPath()` because a Shadow DOM host, such as the Tedi chat
 * widget, retargets `event.target` to the host element.
 */
export function isTypingEvent(
	event: Pick<KeyboardEvent, "composedPath" | "isComposing" | "keyCode">,
): boolean {
	return (
		isImeComposingKey(event) ||
		event
			.composedPath()
			.some(
				(node) =>
					node instanceof HTMLElement &&
					(node.isContentEditable || node.matches(EDITABLE_SELECTOR)),
			)
	);
}

const SHORTCUT_OVERLAYS =
	"[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [aria-modal=true], dialog[open], :popover-open, [data-workspace-chat-command-menu]";

export function openOverlays(): Element[] {
	return Array.from(document.querySelectorAll(SHORTCUT_OVERLAYS)).filter(
		(overlay) =>
			!overlay.closest(
				"[data-closed], [hidden], [inert], [aria-hidden=true]",
			) &&
			overlay.getClientRects().length > 0 &&
			getComputedStyle(overlay).visibility === "visible",
	);
}

export function hasOpenShortcutOverlay(): boolean {
	return openOverlays().length > 0;
}

/** Leave page shortcuts inactive while an editable control or overlay owns the keys. */
export function shouldIgnorePageShortcut(event: KeyboardEvent): boolean {
	return (
		event.defaultPrevented || isTypingEvent(event) || hasOpenShortcutOverlay()
	);
}

/**
 * True on a phone or tablet whose only keyboard is on screen. There Return
 * adds a line and the Send button sends, as in other AI chats: an on-screen
 * keyboard has no Shift+Return, and iOS reports Shift on Return whenever it
 * is about to capitalise, which would flip Return between sending and a new
 * line. Cmd or Ctrl+Return still sends from an iPad's hardware keyboard.
 * The desktop app is excluded: Chromium reports a coarse pointer on some
 * 2-in-1 laptops that have a mouse attached.
 */
export function enterAddsLine(event: {
	key: string;
	metaKey: boolean;
	ctrlKey: boolean;
}): boolean {
	if (event.key !== "Enter" || event.metaKey || event.ctrlKey) return false;
	if (document.documentElement.dataset.desktopApp !== undefined) return false;
	const media = globalThis.matchMedia;
	return (
		typeof media === "function" &&
		media("(hover: none) and (pointer: coarse)").matches
	);
}
