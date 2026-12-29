import type { QueryClient } from "@tanstack/react-query";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	canvasGadgetsQueryOptions,
	outputDetailQueryOptions,
	workspacePreferencesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	appRuntimeCodeQueryOptions,
	canvasGadgetDetailQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import type { CanvasWorkpieceSelection } from "@/lib/canvas-search";
import { workspaceOutputEditors } from "@/lib/workspace-output-editors";
import {
	homeRunQueryOptions,
	homeRunTraceQueryOptions,
} from "@/lib/query-options/home";
import {
	requireRunRouteParam,
	requireUuidRouteParam,
	withFirstPaintDeadline,
} from "@/lib/route-params";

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

/**
 * A link to a file or an app: its details, code and session load beside the
 * workspace's lists. The page would only ask once every list is in. These
 * reads only fill the cache; the page still decides what may open.
 */
export async function prefetchWorkspaceDoc(
	queryClient: QueryClient,
	workspaceId: string,
	doc: CanvasWorkpieceSelection | null,
) {
	if (!doc || doc.type === "repository") return;
	if (doc.type === "output")
		void queryClient.prefetchQuery(outputDetailQueryOptions(doc.id));
	const lists = Promise.all([
		queryClient.ensureQueryData(canvasGadgetsQueryOptions(workspaceId)),
		queryClient.ensureQueryData(workspaceResourcesQueryOptions(workspaceId)),
	]).catch(() => null);
	const openApp = (appId: string) => {
		void queryClient.prefetchQuery(
			canvasGadgetDetailQueryOptions(workspaceId, appId),
		);
		void queryClient.prefetchQuery(
			workspaceOpenQueryOptions(workspaceId, appId),
		);
	};
	if (doc.type === "gadget") openApp(doc.id);
	const loaded = await lists;
	if (!loaded) return;
	const [gadgets, resources] = loaded;
	const appId =
		doc.type === "gadget"
			? doc.id
			: workspaceOutputEditors(resources.items, gadgets.items).get(doc.id);
	if (!appId) return;
	if (doc.type === "output") openApp(appId);
	const revisionId = gadgets.items.find(
		(item) => item.id === appId,
	)?.currentRevisionId;
	if (revisionId)
		void queryClient.prefetchQuery(
			appRuntimeCodeQueryOptions(workspaceId, appId, revisionId),
		);
}
