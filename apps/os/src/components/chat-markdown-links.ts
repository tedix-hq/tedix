import { safeMarkdownHref } from "@tedix/chat-transport/markdown";
import { createContext, type MouseEvent } from "react";
import type { CanvasWorkpieceMode } from "@/lib/canvas-search";

/**
 * Link policy shared with the embedded Tedi widget
 * (`@tedix/chat-transport/markdown`): absolute `https:` destinations open in
 * a new tab; same-origin routes navigate in place; anything else (`http:`,
 * `javascript:`, protocol-relative, mailto) stays literal text.
 */
export function resolveChatMarkdownHref(
	href: string | undefined,
): { href: string; external: boolean } | null {
	if (!href) return null;
	// An exported file is served by the API proxy, not by a screen in the app.
	if (href.startsWith("/api/os-exports/")) return { href, external: true };
	if (href.startsWith("/api/os-output-zip?")) return { href, external: true };
	if (href.startsWith("/") && !href.startsWith("//"))
		return { href, external: false };
	const safe = safeMarkdownHref(href);
	return safe ? { href: safe, external: true } : null;
}

/**
 * Where a chat link to `/outputs/<id>` opens. A Workspace provides a handler
 * so the output opens in its own editor pane instead of leaving the
 * Workspace; without one the link goes to the standalone output page.
 * A Workspace also offers `openEditor`, which opens an app by its id, for
 * example a new editable copy of an uploaded file or an app the agent made.
 * Its `edit` mode shows the changes that wait for a decision.
 */
export const ChatOutputLinkContext = createContext<{
	openOutput?: (outputId: string) => void;
	openEditor?: (gadgetId: string, mode?: CanvasWorkpieceMode) => void;
}>({});

/** A plain primary click; modified clicks keep the browser's own behavior. */
export function isPlainPrimaryClick(
	event: MouseEvent<HTMLAnchorElement>,
): boolean {
	return (
		event.button === 0 &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey
	);
}
