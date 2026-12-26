import type { QueryClient } from "@tanstack/react-query";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceDetailQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	homeRunQueryOptions,
	homeRunTraceQueryOptions,
} from "@/lib/query-options/home";
import {
	requireRunRouteParam,
	requireUuidRouteParam,
	withFirstPaintDeadline,
} from "@/lib/route-params";

export function prefetchCanvasRoute(
	queryClient: QueryClient,
	workspaceId: string,
) {
	// The route and Canvas share the exact workspace read. The access boundary
	// still verifies membership while the resource panes load independently.
	void queryClient.prefetchQuery(workspaceDetailQueryOptions(workspaceId));
	void queryClient.prefetchQuery(canvasGadgetsQueryOptions(workspaceId));
	void queryClient.prefetchQuery(canvasOutputsQueryOptions(workspaceId));
}

/*
 * Detail-route identity loaders.
 *
 * Semantics: a slow read is not evidence of absence.
 *
 * These two loaders used to await an unbounded identity read, with the same
 * exposure that parked the workspace route past the stall watchdog — `osApi`
 * bounds one attempt at 15s and the query client retries twice, so a cold
 * apps/api isolate can hold one ensured read for ~48s against a 20s watchdog.
 * A rejected read rejected the loader, so a transport timeout and a genuine
 * 404 showed the same result to the person opening the page.
 *
 * So the verdict moves to the only layer that can tell those apart: the
 * component's own query, which distinguishes a settled `NOT_FOUND` from every
 * other failure (`@/lib/orpc-error`). What stays in the
 * loader is the part that needs no read at all — a param whose SHAPE cannot
 * name a resource is still an immediate `notFound()`, evidence of absence
 * without asking the server.
 *
 * The read itself keeps its head start and is bounded by
 * `withFirstPaintDeadline`: past the deadline the loader resolves anyway and
 * the route renders, while the read stays in flight against the same cache
 * entry the component's `useQuery` subscribes to. A warm read still gates first
 * paint so the page paints with data; a slow one paints the skeleton and fills
 * in; a missing one paints the not-found state. The loader doesn't send read
 * failures to the route boundary. Output detail does so if the read fails
 * before any data is available.
 */

export async function prefetchOutputRoute(
	queryClient: QueryClient,
	outputId: string,
) {
	const validatedOutputId = requireUuidRouteParam(outputId);
	await withFirstPaintDeadline(
		queryClient.ensureQueryData(outputDetailQueryOptions(validatedOutputId)),
	);
	return { outputId: validatedOutputId };
}

export async function prefetchHomeExecutionRoute(
	queryClient: QueryClient,
	runId: string,
) {
	const validatedRunId = requireRunRouteParam(runId);
	await withFirstPaintDeadline(
		Promise.all([
			queryClient.ensureQueryData(homeRunQueryOptions(validatedRunId)),
			queryClient.ensureQueryData(homeRunTraceQueryOptions(validatedRunId)),
		]),
	);
	return { runId: validatedRunId };
}

/*
 * List-route prefetchers.
 *
 * `defaultPreload: "intent"` already fetches a route's component chunk on hover
 * or touch; without a loader it fetches no DATA, so the page still starts its
 * reads after it renders. These close that gap.
 *
 * Every one of them uses `Promise.allSettled`, deliberately: a list route's
 * reads are independent, and a failed read must not reject the loader. A
 * rejected loader blocks the navigation entirely and shows the route error
 * boundary, when the honest outcome is to land on the page and let the
 * surface's own `useQuery` render its error state. The detail loaders above
 * reach the same outcome from the other direction: they still validate the
 * param shape synchronously, but their read is bounded and non-throwing.
 *
 * Each call passes the SAME input constant its surface passes. A generated key
 * encodes the complete input, so a loader that guessed the limit would warm a
 * different cache entry than the component reads and the prefetch would be
 * silently dead — which is why those limits live beside the domain query factories.
 */

export async function prefetchWorkspacesRoute(queryClient: QueryClient) {
	await Promise.allSettled([
		queryClient.ensureQueryData(activeWorkspacesQueryOptions()),
		queryClient.ensureQueryData(workspacePreferencesQueryOptions()),
	]);
}

export async function prefetchOutputsRoute(queryClient: QueryClient) {
	await queryClient.ensureQueryData(activeOutputLibraryQueryOptions()).catch(
		// The library is this route's only read; landing on the page with its own
		// error state beats blocking the navigation.
		() => undefined,
	);
}
