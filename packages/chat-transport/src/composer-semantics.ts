/**
 * Composer rules both chat surfaces have to agree on, in one place.
 *
 * These are small, but they had drifted in the way small shared rules do: OS
 * chat owned a tested `isImeComposing` while the embedded widget open-coded a
 * weaker check inline, and OS owned a documented 64px sticky-scroll threshold
 * while the widget open-coded 96px with nothing asserting it. Neither
 * divergence was a decision — the widget simply never got the second half of
 * the rule.
 *
 * Framework-neutral on purpose: OS passes React synthetic events, the widget
 * passes raw DOM events, so the contract is the *signal* each carries rather
 * than either event type.
 */

/** The composition-relevant slice of a keyboard event, from either surface. */
export interface CompositionKeySignal {
	isComposing?: boolean;
	keyCode?: number;
}

/**
 * True while an input method editor owns the keystroke, so commit-on-Enter
 * stays inert until the candidate is chosen.
 *
 * `keyCode === 229` is not redundant with `isComposing`: it is the only signal
 * some browsers give during composition (older Safari and several Android
 * IMEs never set `isComposing`). Dropping it is what lets Enter send a
 * half-composed word — the exact defect this consolidates away, since the
 * widget checked only `isComposing`.
 */
export function isImeComposingKey(signal: CompositionKeySignal): boolean {
	return signal.isComposing === true || signal.keyCode === 229;
}

/**
 * Near-bottom threshold for sticky autoscroll. Generous on purpose: a tight
 * threshold detaches follow-mode on sub-pixel rounding while text streams
 * (classic streaming-chat jitter). Anything within 64px of the bottom still
 * counts as pinned; a real upward scroll detaches following.
 */
export const STICKY_SCROLL_THRESHOLD_PX = 64;

/** The scroll geometry the near-bottom test needs, from any scroll container. */
export interface ScrollMetrics {
	scrollHeight: number;
	scrollTop: number;
	clientHeight: number;
}

export function isNearBottom(
	metrics: ScrollMetrics,
	threshold: number = STICKY_SCROLL_THRESHOLD_PX,
): boolean {
	return (
		metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold
	);
}

type FollowPosition = { current: number };

export function scrollToLatest(
	element: HTMLElement,
	position?: FollowPosition,
) {
	element.scrollTop = element.scrollHeight;
	if (position) position.current = element.scrollTop;
}

export function shouldFollowAfterScroll(
	metrics: ScrollMetrics,
	wasFollowing: boolean,
	lastFollowTop: number,
	threshold?: number,
): boolean {
	// A scroll event can arrive after a new card has grown the transcript.
	// Retain follow mode if the reader hasn't moved up from the last pinned
	// position. Check the current end too: a shrink can clamp scrollTop down.
	return (
		isNearBottom(metrics, threshold) ||
		(wasFollowing && metrics.scrollTop >= lastFollowTop)
	);
}

/**
 * Reflow changes transcript geometry without changing its messages: pictures
 * load, cards grow and the viewport resizes. Preserve the reader's existing
 * follow intent rather than deriving it from the newly resized viewport (which
 * may already be hundreds of pixels from the tail).
 */
export function observeScrollResize(
	element: HTMLElement,
	shouldFollow: () => boolean,
	position?: FollowPosition,
): () => void {
	if (typeof ResizeObserver === "undefined") return () => {};
	let disposed = false;
	const observer = new ResizeObserver(() => {
		if (!disposed && shouldFollow()) scrollToLatest(element, position);
	});
	observer.observe(element);
	// The viewport keeps its own size when a row in it grows.
	const watched = new WeakSet<Element>();
	const watchRows = () => {
		for (const row of Array.from(element.children)) {
			if (watched.has(row)) continue;
			watched.add(row);
			observer.observe(row);
		}
	};
	watchRows();
	const rows = new MutationObserver(watchRows);
	rows.observe(element, { childList: true });
	return () => {
		disposed = true;
		observer.disconnect();
		rows.disconnect();
	};
}
