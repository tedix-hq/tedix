import { useCallback, useEffect, useRef, useState } from "react";
import type { CopyContent } from "@/lib/reply-clipboard";

/**
 * Copy for content too long or rich for Kumo's ClipboardText or
 * InlineCopyText: drafts, code blocks, JSON, whole messages, and links that
 * are minted on click. Short values that are already on screen (links, ids,
 * URLs) use `@/components/kumo/clipboard-text` or Kumo InlineCopyText.
 */

/** Writes to the clipboard and says whether the browser allowed it. */
export async function copyText(
	content: string | CopyContent,
): Promise<boolean> {
	const { text, html }: CopyContent =
		typeof content === "string" ? { text: content } : content;
	try {
		if (!navigator.clipboard) return false;
		if (html && typeof ClipboardItem !== "undefined")
			await navigator.clipboard.write([
				new ClipboardItem({
					"text/plain": new Blob([text], { type: "text/plain" }),
					"text/html": new Blob([html], { type: "text/html" }),
				}),
			]);
		else await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

export type CopyState = "idle" | "copied" | "failed";

const COPIED_RESET_MS = 2000;

/**
 * Copies and reports how it went: "copied" for about two seconds, or
 * "failed" until the next try, so the person knows to copy it by hand.
 */
export function useCopyText(): {
	state: CopyState;
	copied: boolean;
	copy: (content: string | CopyContent) => Promise<boolean>;
} {
	const [state, setState] = useState<CopyState>("idle");
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);
	const copy = useCallback(async (content: string | CopyContent) => {
		const ok = await copyText(content);
		if (timer.current) clearTimeout(timer.current);
		timer.current = ok
			? setTimeout(() => setState("idle"), COPIED_RESET_MS)
			: null;
		setState(ok ? "copied" : "failed");
		return ok;
	}, []);
	return { state, copied: state === "copied", copy };
}
