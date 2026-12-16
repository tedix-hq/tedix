import { notFound } from "@tanstack/react-router";

export const UUID_ROUTE_PARAM =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuidRouteParam(value: unknown): value is string {
	return typeof value === "string" && UUID_ROUTE_PARAM.test(value);
}

export function optionalUuidSearchParam(value: unknown): string | undefined {
	return isUuidRouteParam(value) ? value : undefined;
}

export function requireUuidRouteParam(value: string): string {
	if (!isUuidRouteParam(value)) throw notFound();
	return value;
}

export function requireRunRouteParam(value: string): string {
	if (value.length === 0 || value.length > 256 || value.trim() !== value) {
		throw notFound();
	}
	return value;
}

/**
 * How long a route loader may hold first paint on a warm-up read.
 *
 * A loader await is NOT bounded by the API transport alone. `osApi` aborts an
 * attempt at `OS_API_REQUEST_TIMEOUT_MS` (15s), but the query client retries
 * twice (`router.tsx`), so one ensured read has a ~48s worst case — more than
 * twice `OS_ROUTE_PENDING_STALL_MS` (20s). A cold apps/api isolate that eats
 * one attempt therefore parks the route on the pending screen until the stall
 * watchdog fires: the route never failed, it was still legitimately waiting.
 *
 * So the awaited part of a loader carries its own deadline, well under the
 * watchdog. Past it the loader resolves anyway and the route renders its shell;
 * the read is NOT cancelled — it stays in flight and lands in the same cache
 * entry the component's own `useQuery` is subscribed to, so the data streams in
 * with no second request. First paint stops being hostage to the slowest read.
 */
const OS_LOADER_FIRST_PAINT_DEADLINE_MS = 4_000;

/**
 * Resolve with the read's value, or with `undefined` once the deadline passes
 * or the read rejects. Never rejects: a loader that throws blocks the
 * navigation and shows the route error boundary, when the honest outcome is to
 * land on the page and let the surface render its own state.
 */
export function withFirstPaintDeadline<T>(
	read: Promise<T>,
	deadlineMs: number = OS_LOADER_FIRST_PAINT_DEADLINE_MS,
): Promise<T | undefined> {
	return new Promise<T | undefined>((resolve) => {
		const timer = setTimeout(() => resolve(undefined), deadlineMs);
		read.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				clearTimeout(timer);
				resolve(undefined);
			},
		);
	});
}
