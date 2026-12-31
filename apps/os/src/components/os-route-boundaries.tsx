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
import { offlineShell } from "@/lib/os-offline-shell";
import { hasUnsavedOsInput, OS_RELOAD_NOTICE_ID } from "@/lib/reload-safety";
import { OS_COPY } from "@/shared/os-copy";
import {
	isStaleChunkError,
	nextStaleChunkRetryDelay,
	reloadForStaleChunkRetry,
	reloadOnceForStaleChunk,
} from "./os-route-chunk-reload";

export {
	clearOsChunkReloadGuard,
	OS_CHUNK_RELOAD_GUARD_KEY,
	OS_CHUNK_RELOAD_REARM_MS,
	reloadOnceForStaleChunk,
} from "./os-route-chunk-reload";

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

	const offline = !navigator.onLine;
	const inShell = useOpenCommandPalette() !== null;
	// A layout or a workspace that was never loaded fails above the shell. Put
	// the menu back, so the person can return to pages already opened.
	const Shell = offline && !inShell ? offlineShell() : undefined;
	useEffect(() => {
		if (!offline) return;
		const onOnline = () => {
			queryErrorResetBoundary.reset();
			reset();
			void router.invalidate();
		};
		window.addEventListener("online", onOnline, { once: true });
		return () => window.removeEventListener("online", onOnline);
	}, [offline, queryErrorResetBoundary, reset, router]);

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

	const panel = (
		<Page
			className={`items-center justify-center ${inShell || Shell ? "" : "min-h-dvh"}`}
			role="alert"
		>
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
						{updated
							? "Tedix OS was updated"
							: offline
								? "No connection"
								: "This view could not be loaded"}
					</EmptyTitle>
					<EmptyDescription>
						{confirmingReload
							? "Drafts and unsaved changes on this page may be lost."
							: updated
								? "This view needs the new version. Reload to keep working."
								: offline
									? "This page opens by itself when you are back online."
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
							<Button onClick={retry}>Try again</Button>
							{offline && router.history.canGoBack() ? (
								<Button variant="outline" onClick={() => router.history.back()}>
									Go back
								</Button>
							) : null}
							{offline ? null : (
								<Button variant="outline" onClick={reload}>
									Reload
								</Button>
							)}
						</>
					)}
				</EmptyContent>
			</Empty>
		</Page>
	);
	return Shell ? <Shell pageUnavailable workspaceContent={panel} /> : panel;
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
								onClick={() => openPalette()}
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
