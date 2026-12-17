import type { QueryClient } from "@tanstack/react-query";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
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

export async function prefetchCanvasRoute(
	queryClient: QueryClient,
	requestedWorkspaceId?: string,
) {
	const workspacesPromise = queryClient.ensureQueryData(
		activeWorkspacesQueryOptions(),
	);
	/*
	 * Warm the resource caches WITHOUT blocking first paint. This loader used to
	 * await gadgets and outputs too, which held the whole route on three reads --
	 * on a cold API isolate the pending screen sat for tens of seconds with no
	 * feedback and no bound. The resource rail and the workpiece pane each carry
	 * their own skeletons for exactly these queries, so the only read the route
	 * genuinely needs before painting is the workspace list (membership and the
	 * fallback id). `void` + allSettled: a failed prefetch surfaces where the
	 * component retries it, never as a route error.
	 */
	const warmResources = (workspaceId: string) => {
		void Promise.allSettled([
			queryClient.ensureQueryData(canvasGadgetsQueryOptions(workspaceId)),
			queryClient.ensureQueryData(canvasOutputsQueryOptions(workspaceId)),
		]);
	};
	// The fallback warm-up follows the list whenever it lands, deadline or not,
	// so a slow list still primes the rail instead of leaving it cold.
	const resolveWorkspaceId = (workspaces: {
		items: readonly { id: string }[];
	}) =>
		requestedWorkspaceId &&
		workspaces.items.some(({ id }) => id === requestedWorkspaceId)
			? requestedWorkspaceId
			: workspaces.items[0]?.id;
	if (requestedWorkspaceId) warmResources(requestedWorkspaceId);
	void workspacesPromise.then(
		(workspaces) => {
			const workspaceId = resolveWorkspaceId(workspaces);
			if (workspaceId && workspaceId !== requestedWorkspaceId) {
				warmResources(workspaceId);
			}
		},
		() => undefined,
	);

	const workspaces = await withFirstPaintDeadline(workspacesPromise);
	// Past the deadline (or on a failed read) the route renders its shell and
	// `CanvasPage`'s own `activeWorkspaces` query resolves the selection; the
	// loader's return value is warm-up evidence, not a render input.
	if (!workspaces) return { workspaceId: requestedWorkspaceId };
	return { workspaceId: resolveWorkspaceId(workspaces) };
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
 * The difference from the canvas loader is that HERE the await also decided
 * whether the resource exists: a rejected read rejected the loader, so a
 * transport timeout and a genuine 404 were the same outcome to the operator.
 * That is the dishonest case — telling someone their run is gone because an
 * isolate was cold.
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
