import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { loadAppRuntimeCode } from "@/lib/app-runtime-code-store";
import {
	activeOutputLibraryQueryOptions,
	activeWorkspacesQueryOptions,
	CANVAS_RESOURCE_LIST_LIMIT,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceDetailQueryOptions,
	workspacePreferencesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	appRuntimeCodeQueryOptions,
	canvasGadgetDetailQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import type { CanvasWorkpieceSelection } from "@/lib/canvas-search";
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
	await queryClient
		.ensureQueryData(activeOutputLibraryQueryOptions({ includeMakers: true }))
		.catch(
			// The library is this route's only read; landing on the page with its own
			// error state beats blocking the navigation.
			() => undefined,
		);
}

type OpenedItem = Awaited<
	ReturnType<typeof osApi.osWorkspaces.workspaces.openItem>
>;

/** A reply asked for when a file was pointed at still serves the click after it. */
const POINTED_AT_MS = 10_000;

/**
 * A link to a file or an app: one reply carries what its page needs, so one
 * slow server cannot hold it up eight times. Every part keeps the cache entry
 * the page reads it from. When the reply fails, the lists fail with it and the
 * page offers Try again. The server checks access before it answers.
 */
export function prefetchWorkspaceItem(
	queryClient: QueryClient,
	workspaceId: string,
	doc: CanvasWorkpieceSelection | null,
	/** False when the file is only pointed at. */
	opening: boolean,
) {
	if (!doc || doc.type === "repository") return;
	// The page's code runs beside the reply, not after it.
	void import("@/components/canvas-doc-panel").catch(() => undefined);
	const startedAt = Date.now();
	/** Keep what another read or a live change brought in the meantime. */
	const fill = (queryKey: QueryKey, data: unknown) => {
		const state = queryClient.getQueryState(queryKey);
		if (data && !(state?.data && state.dataUpdatedAt > startedAt))
			queryClient.setQueryData(queryKey, data);
	};
	const input = {
		workspaceId,
		itemType: doc.type,
		itemId: doc.id,
		limit: CANVAS_RESOURCE_LIST_LIMIT,
	};
	const read = async () => {
		let item: OpenedItem | undefined;
		const code = await loadAppRuntimeCode(async (knownFilesSha256) => {
			item = await osApi.osWorkspaces.workspaces.openItem({
				...input,
				knownFilesSha256,
			});
			return item.code ?? { code: null };
		});
		if (!item) throw new Error("The file reply is missing");
		const { access, workspace, output, gadget, opened } = item;
		// The page asks for these two itself as well; the first answer counts.
		fill(
			osQuery.osCollaborators.access.queryOptions({ input: { workspaceId } })
				.queryKey,
			access,
		);
		fill(workspaceDetailQueryOptions(workspaceId).queryKey, workspace);
		if (output)
			fill(outputDetailQueryOptions(output.output.id).queryKey, output);
		const appId = gadget?.gadget.id;
		if (appId) {
			fill(canvasGadgetDetailQueryOptions(workspaceId, appId).queryKey, gadget);
			fill(workspaceOpenQueryOptions(workspaceId, appId).queryKey, opened);
			if (code.code)
				fill(
					appRuntimeCodeQueryOptions(workspaceId, appId, code.code.revisionId)
						.queryKey,
					code,
				);
		}
		return item;
	};
	// Asked through the cache for the usual retries after a network failure.
	const { queryKey } = osQuery.osWorkspaces.workspaces.openItem.queryOptions({
		input,
	});
	const reply = queryClient.fetchQuery({
		queryKey,
		queryFn: read,
		staleTime: POINTED_AT_MS,
		gcTime: POINTED_AT_MS,
	});
	const wait = <Data>(
		options: { queryKey: QueryKey },
		pick: (item: OpenedItem) => Data,
	) =>
		void queryClient
			.prefetchQuery({
				queryKey: options.queryKey,
				queryFn: async () => pick(await reply),
				retry: false,
			})
			.then(() => {
				// The reply holds the first page; the file opens without the rest.
				const page = queryClient.getQueryData<{ nextOffset?: number | null }>(
					options.queryKey,
				);
				if (page?.nextOffset)
					return queryClient.prefetchQuery({ ...options, staleTime: 0 });
			});
	wait(canvasGadgetsQueryOptions(workspaceId), (item) => item.gadgets);
	wait(canvasOutputsQueryOptions(workspaceId), (item) => item.outputs);
	wait(workspaceResourcesQueryOptions(workspaceId), (item) => item.resources);
	// One opening per reply: coming back to the file asks again.
	reply
		.finally(() => {
			if (opening) queryClient.removeQueries({ queryKey, exact: true });
		})
		.catch(() => undefined);
}
