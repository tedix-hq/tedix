import { hasUnsavedOsInput, isOsDocumentLeaving } from "@/lib/reload-safety";

/**
 * OS is a code-split SPA served with hashed asset names, so every deploy
 * retires the chunk URLs an already-open tab still holds. The next lazy import
 * in that tab rejects — "Failed to fetch dynamically imported module" — and the
 * router shows its error panel. Retry cannot fix this: the module the router
 * wants no longer exists on the origin.
 *
 * The only recovery is a document reload onto the new manifest. That must be
 * strictly bounded, because a reload triggered by a render failure is exactly
 * the shape of an infinite loop: a marker in `sessionStorage` allows ONE reload
 * per tab, and `clearOsChunkReloadGuard` (armed from the entry, on a delay)
 * re-arms it only for a document that actually stayed alive.
 */
export const OS_CHUNK_RELOAD_GUARD_KEY = "tedix-os-chunk-reload";

/** How long a document must survive before it may reload for a chunk again. */
export const OS_CHUNK_RELOAD_REARM_MS = 10_000;

const STALE_CHUNK_PATTERNS = [
	/failed to fetch dynamically imported module/i,
	/error loading dynamically imported module/i,
	/importing a module script failed/i,
	/['"]text\/html['"] is not a valid javascript mime type/i,
	/unable to preload css/i,
];

export function isStaleChunkError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return STALE_CHUNK_PATTERNS.some((pattern) => pattern.test(message));
}

type ReloadWindow = {
	sessionStorage: Pick<Storage, "getItem" | "removeItem" | "setItem">;
	location: { reload: () => void };
};

/**
 * Reload once for a stale chunk. Returns whether the document is being
 * replaced (a reload was started, or the person is already leaving), so the
 * caller can skip work the unload would discard.
 */
export function reloadOnceForStaleChunk(
	win: ReloadWindow,
	error: unknown,
): boolean {
	if (!isStaleChunkError(error)) return false;
	// With no network a reload ends on the browser's own error page.
	if (!navigator.onLine) return false;
	// Safari cancels in-flight imports when a document navigation starts. A
	// reload here would cancel that navigation and return to this page.
	if (isOsDocumentLeaving(document)) return true;
	if (hasUnsavedOsInput(document)) return false;
	try {
		if (win.sessionStorage.getItem(OS_CHUNK_RELOAD_GUARD_KEY) !== null) {
			// Already reloaded in this tab and still broken: reloading again
			// would loop. Fall through to the error panel.
			return false;
		}
		win.sessionStorage.setItem(OS_CHUNK_RELOAD_GUARD_KEY, "1");
	} catch {
		// Without a guard there is no loop protection, so do not reload at all.
		return false;
	}
	win.location.reload();
	return true;
}

/**
 * The asset server can refuse scripts for a short while, and the one reload
 * above then fails too. Waiting and reloading again fixes that without a
 * person, so the panel tries a few more times with growing pauses. The count
 * lives apart from the one-shot guard, which is re-armed while the panel
 * waits, and it lapses after an hour so a later failure gets its own tries.
 */
export const OS_CHUNK_RETRY_KEY = "tedix-os-chunk-retry";
const OS_CHUNK_RETRY_DELAYS_MS = [30_000, 120_000, 300_000];
const OS_CHUNK_RETRY_WINDOW_MS = 60 * 60_000;

/** How long to wait before the next automatic reload, or null when none is left. */
export function nextStaleChunkRetryDelay(
	win: Pick<ReloadWindow, "sessionStorage">,
	error: unknown,
	now = Date.now(),
): number | null {
	if (!isStaleChunkError(error)) return null;
	try {
		return OS_CHUNK_RETRY_DELAYS_MS[readChunkRetry(win, now)[0]] ?? null;
	} catch {
		return null;
	}
}

function readChunkRetry(
	win: Pick<ReloadWindow, "sessionStorage">,
	now: number,
): [count: number, since: number] {
	const [count, since] = (win.sessionStorage.getItem(OS_CHUNK_RETRY_KEY) ?? "")
		.split(":")
		.map(Number);
	return Number.isInteger(count) &&
		Number.isFinite(since) &&
		now - since! < OS_CHUNK_RETRY_WINDOW_MS
		? [count!, since!]
		: [0, now];
}

/** Reload for a waited retry, unless that would lose input or no count can be kept. */
export function reloadForStaleChunkRetry(
	win: ReloadWindow,
	now = Date.now(),
): boolean {
	if (isOsDocumentLeaving(document)) return true;
	if (hasUnsavedOsInput(document)) return false;
	try {
		const [count, since] = readChunkRetry(win, now);
		if (count >= OS_CHUNK_RETRY_DELAYS_MS.length) return false;
		win.sessionStorage.setItem(OS_CHUNK_RETRY_KEY, `${count + 1}:${since}`);
	} catch {
		return false;
	}
	win.location.reload();
	return true;
}

/**
 * Re-arm the one-shot after a document has stayed up. A looping reload hits the
 * boundary long before this fires, so the guard survives to break the loop.
 */
export function clearOsChunkReloadGuard(win: {
	sessionStorage: Pick<Storage, "removeItem">;
}): void {
	try {
		win.sessionStorage.removeItem(OS_CHUNK_RELOAD_GUARD_KEY);
	} catch {
		// Nothing to clear.
	}
}
