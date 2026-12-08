import {
	ArrowsClockwise,
	MagnifyingGlass,
	MapTrifold,
	WarningCircle,
} from "@phosphor-icons/react";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Loader } from "@/components/kumo/loader";
import { Page } from "@/components/kumo/page";
import { osToastManager } from "@/components/kumo/toast";
import { reportOsIssue } from "@/lib/error-reporting/install";
import { useOpenCommandPalette } from "@/lib/os-command-palette-context";
import {
	hasUnsavedOsInput,
	isOsDocumentLeaving,
	OS_RELOAD_NOTICE_ID,
} from "@/lib/reload-safety";
import { OS_COPY } from "@/shared/os-copy";

/**
 * How long the global pending spinner may stand before it escalates to a
 * visible stalled state (otherwise a direct document load can wedge on this
 * spinner forever, with zero console output).
 *
 * The awaits behind this component are a route's lazy chunk imports and its
 * loader. Loader reads go through `osApi`, whose transport aborts at
 * `OS_API_REQUEST_TIMEOUT_MS` (15s) per attempt — but a chunk `import()` has
 * no timeout and no retry, and a fetch that never settles rejects nothing, so
 * nothing downstream can bound it. 20s clears one full bounded API attempt
 * plus chunk-load headroom on a cold path; anything past it is a wedge, not a
 * slow load. The stalled panel self-heals: the router still swaps the real
 * route in whenever the load finally completes.
 */
export const OS_ROUTE_PENDING_STALL_MS = 20_000;

export function OsRoutePending({
	stallAfterMs = OS_ROUTE_PENDING_STALL_MS,
	reload = () => window.location.reload(),
}: {
	stallAfterMs?: number;
	reload?: () => void;
} = {}) {
	const [stalled, setStalled] = useState(false);

	useEffect(() => {
		const timer = window.setTimeout(() => setStalled(true), stallAfterMs);
		return () => window.clearTimeout(timer);
	}, [stallAfterMs]);

	useEffect(() => {
		if (!stalled) return;
		// The wedge this bounds produced ZERO output — nothing rejected, so no
		// boundary and no report ever fired. This report turns the
		// next occurrence into a diagnosis instead of a mystery.
		const error = new Error(
			`OS route load still pending after ${stallAfterMs}ms at ${window.location.pathname}`,
		);
		reportOsIssue("os.route-pending-stall", error, {
			handled: true,
			captureMechanism: "explicit",
		});
	}, [stallAfterMs, stalled]);

	if (stalled) {
		return (
			<Page className="min-h-dvh items-center justify-center" role="alert">
				<Empty className="min-h-64">
					<EmptyHeader>
						<EmptyMedia variant="icon">
							<WarningCircle aria-hidden="true" />
						</EmptyMedia>
						<EmptyTitle>Tedix OS is taking too long to load</EmptyTitle>
						<EmptyDescription>
							The page has been loading for longer than expected. Reloading
							usually resolves this.
						</EmptyDescription>
					</EmptyHeader>
					<EmptyContent>
						<Button variant="outline" onClick={reload}>
							Reload
						</Button>
					</EmptyContent>
				</Empty>
			</Page>
		);
	}

	return (
		<main
			className="centered-state bg-kumo-base text-kumo-default"
			aria-busy="true"
			aria-live="polite"
			role="status"
		>
			<div className="flex items-center gap-2 text-kumo-subtle type-tedix-body">
				<Loader aria-hidden="true" />
				<span>{OS_COPY.routePending.loading}</span>
			</div>
		</main>
	);
}

// ---------------------------------------------------------------------------
// Stale-chunk recovery
// ---------------------------------------------------------------------------

/**
 * OS is a code-split SPA served with hashed asset names, so every deploy
 * retires the chunk URLs an already-open tab still holds. The next lazy import
 * in that tab rejects — "Failed to fetch dynamically imported module" — and the
 * router renders the dead panel below, which no Retry can fix: the module the
 * router wants no longer exists on the origin.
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
export const OS_CHUNK_RETRY_DELAYS_MS = [30_000, 120_000, 300_000];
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

/**
 * The router hands every boundary the raw thrown value, not an `Error`
 * (`ErrorComponentProps.error` is `unknown` since router-core 1.171.28), so
 * this reads the props off the router contract rather than a local shape.
 * Everything downstream — stale-chunk detection and the reporter — already
 * accepts an arbitrary caught value.
 */
export function OsRouteError({ error, reset }: ErrorComponentProps) {
	const router = useRouter();
	const queryErrorResetBoundary = useQueryErrorResetBoundary();
	// After an update the files this view needs are gone from the server, so
	// Retry cannot work: the panel offers the reload instead. The same import
	// error appears with no network, where a reload would not help.
	const updated = isStaleChunkError(error) && navigator.onLine;
	const [confirmingReload, setConfirmingReload] = useState(false);

	useEffect(() => {
		// A tab open across a deploy fails its next lazy import against retired
		// asset URLs; Retry cannot fix that, only a reload onto the new manifest.
		if (reloadOnceForStaleChunk(window, error)) return;
		const retryIn = navigator.onLine
			? nextStaleChunkRetryDelay(window, error)
			: null;
		const retrying =
			retryIn === null
				? undefined
				: setTimeout(() => reloadForStaleChunkRetry(window), retryIn);
		// The panel now carries the reload itself; a toast asking for the same
		// thing beside it is noise.
		if (isStaleChunkError(error)) osToastManager.close(OS_RELOAD_NOTICE_ID);
		// This component is both the router's `defaultErrorComponent` and the
		// per-route `errorComponent`, so one capture site covers every React
		// boundary in the app. The "react" mechanism keeps a caught render
		// failure distinguishable from a window error or a rejected promise.
		reportOsIssue("os.route-boundary", error, {
			handled: false,
			captureMechanism: "react",
		});
		queryErrorResetBoundary.reset();
		return () => clearTimeout(retrying);
	}, [error, queryErrorResetBoundary]);

	const reload = () => {
		if (!confirmingReload && hasUnsavedOsInput(document)) {
			setConfirmingReload(true);
			return;
		}
		window.location.reload();
	};
	const retry = () => {
		queryErrorResetBoundary.reset();
		reset();
		void router.invalidate();
	};

	return (
		<Page className="min-h-dvh items-center justify-center" role="alert">
			<Empty className="min-h-64">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						{updated ? (
							<ArrowsClockwise aria-hidden="true" />
						) : (
							<WarningCircle aria-hidden="true" />
						)}
					</EmptyMedia>
					<EmptyTitle>
						{updated ? "Tedix OS was updated" : "This view could not be loaded"}
					</EmptyTitle>
					<EmptyDescription>
						{confirmingReload
							? "Drafts and unsaved changes on this page may be lost."
							: updated
								? "This view needs the new version. Reload to keep working."
								: "Retry first. If it keeps failing, reload Tedix OS."}
					</EmptyDescription>
				</EmptyHeader>
				<EmptyContent className="flex-row justify-center gap-2">
					{confirmingReload ? (
						<>
							<Button onClick={reload}>Reload anyway</Button>
							<Button
								variant="outline"
								onClick={() => setConfirmingReload(false)}
							>
								Cancel
							</Button>
						</>
					) : updated ? (
						<Button onClick={reload}>Reload</Button>
					) : (
						<>
							<Button onClick={retry}>Retry</Button>
							<Button variant="outline" onClick={reload}>
								Reload
							</Button>
						</>
					)}
				</EmptyContent>
			</Empty>
		</Page>
	);
}

/**
 * Any address that matches no page. Inside the shell it keeps the sidebar, so
 * the person can go anywhere from here; Home and search are the shortcuts.
 */
export function OsRouteNotFound() {
	const openPalette = useOpenCommandPalette();
	return (
		<Page className="justify-center">
			<Empty
				icon={
					<MapTrifold aria-hidden className="text-kumo-inactive" size={48} />
				}
				title="Page not found"
				description="Nothing lives at this address. The link may be mistyped, or the page was moved or removed."
				contents={
					<div className="flex flex-wrap justify-center gap-2">
						<Button render={<a href="/" />} variant="default">
							Go to Home
						</Button>
						{openPalette ? (
							<Button
								icon={<MagnifyingGlass size={16} />}
								onClick={openPalette}
								variant="outline"
							>
								Search
							</Button>
						) : null}
					</div>
				}
			/>
		</Page>
	);
}
