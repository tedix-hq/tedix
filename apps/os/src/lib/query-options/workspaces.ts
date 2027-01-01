import { osApi } from "@/lib/api";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery, type ClientInput } from "@/lib/os-query-options";

/** Stable inputs shared by route loaders, components, and realtime invalidation. */
export const ACTIVE_WORKSPACES_INPUT = {
	status: "active" as const,
	limit: 100,
};

export const ARCHIVED_WORKSPACES_INPUT = {
	status: "archived" as const,
	limit: 100,
};

export const ACTIVE_OUTPUT_LIBRARY_INPUT = {
	status: "active" as const,
	limit: 200,
};

/** One page of a workspace's files, apps or sources; `everyPage` reads on. */
export const CANVAS_RESOURCE_LIST_LIMIT = 100;

/** A page of the lists read whole: the API's most, so large lists take fewer trips. */
const WHOLE_LIST_PAGE = 200;

/** Far more than a workspace holds; a list this long stays marked truncated. */
const MOST_PAGES = 20;

/**
 * Adds the pages after `first`. A workspace shows and counts all its files,
 * and most have one page, so this usually asks for nothing more.
 */
export async function everyPage<
	Page extends {
		items: { id: string }[];
		truncated: boolean;
		nextOffset?: number | null;
	},
>(first: Page, next: (offset: number) => Promise<Page>): Promise<Page> {
	let last = first;
	// By id: a file added in between moves the ones after it to a later page.
	const items = new Map(first.items.map((item) => [item.id, item]));
	for (let page = 1; page < MOST_PAGES && last.nextOffset; page++) {
		last = await next(last.nextOffset);
		for (const item of last.items) items.set(item.id, item);
	}
	return last === first
		? first
		: {
				...first,
				items: [...items.values()],
				truncated: last.truncated,
				nextOffset: last.nextOffset,
			};
}

/**
 * List limits that are part of a generated key's INPUT, so a route loader and
 * its surface must pass the identical number or they warm and read two
 * different cache entries — a loader that silently prefetches the wrong entry
 * is worse than no loader. They live here, beside the other shared inputs,
 * precisely so there is one source of truth to change.
 */
export const BLUEPRINTS_LIST_LIMIT = 100;

export const BLUEPRINT_GALLERY_LIMIT = 100;

/**
 * The workspace library's list. `search` filters server-side, so a match is
 * found across every workspace the caller can open — not just the loaded page.
 * Callers sharing the unfiltered list pass nothing and keep the shared key.
 */
export const activeWorkspacesQueryOptions = (
	search?: string,
	buildOnly?: true,
) =>
	osQuery.osWorkspaces.workspaces.list.queryOptions({
		input: {
			...ACTIVE_WORKSPACES_INPUT,
			...(search ? { search } : {}),
			...(buildOnly ? { buildOnly } : {}),
		},
	});

export const archivedWorkspacesQueryOptions = () =>
	osQuery.osWorkspaces.workspaces.list.queryOptions({
		input: ARCHIVED_WORKSPACES_INPUT,
	});

export const workspaceDetailQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.workspaces.get.queryOptions({ input: { workspaceId } });

export const workspacePreferencesQueryOptions = () =>
	osQuery.osWorkspaces.workspacePreferences.list.queryOptions({ input: {} });

export const blueprintListQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.blueprints.list.queryOptions({ input: { limit } });

type LibraryFilters = Pick<
	ClientInput<typeof osApi.osWorkspaces.outputs.library>,
	"search" | "maker" | "includeMakers"
>;

type LibraryCursor = ClientInput<
	typeof osApi.osWorkspaces.outputs.library
>["before"];

export const fileSearchQueryOptions = (
	status: "active" | "archived",
	search: string,
) =>
	osQuery.osWorkspaces.outputs.library.infiniteOptions({
		meta: LIVE_QUERY_META,
		input: (before: LibraryCursor) => ({
			status,
			search,
			limit: ACTIVE_OUTPUT_LIBRARY_INPUT.limit,
			before,
		}),
		initialPageParam: undefined as LibraryCursor,
		getNextPageParam: (page, _pages, before) => {
			const last = page.items.at(-1);
			// During rollout an older API can ignore the cursor.
			if (!page.truncated || !last || before?.outputId === last.output.id)
				return;
			return {
				archivedAt: last.archivedAt,
				updatedAt: last.output.updatedAt,
				outputId: last.output.id,
			};
		},
	});

export const activeOutputLibraryQueryOptions = (filters?: LibraryFilters) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: { ...ACTIVE_OUTPUT_LIBRARY_INPUT, ...filters },
		meta: LIVE_QUERY_META,
	});

export const archivedOutputLibraryQueryOptions = (filters?: LibraryFilters) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: {
			...ACTIVE_OUTPUT_LIBRARY_INPUT,
			status: "archived",
			...filters,
		},
		meta: LIVE_QUERY_META,
	});

export const canvasOutputLibraryQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: { workspaceId, limit: CANVAS_RESOURCE_LIST_LIMIT },
	});

export const outputDetailQueryOptions = (outputId: string) =>
	osQuery.osWorkspaces.outputs.get.queryOptions({ input: { outputId } });

/** An image of a saved file, stored or linked. Its bytes do not change, so one read serves every use. */
export const outputImageQueryOptions = (input: {
	workspaceId?: string;
	outputId: string;
	url: string;
}) => ({
	...osQuery.osWorkspaces.outputs.image.queryOptions({ input }),
	staleTime: Number.POSITIVE_INFINITY,
});

/** Canonical Canvas requests shared by the route loader and mounted surface. */
export const canvasGadgetsQueryOptions = (
	workspaceId: string,
	options?: { excludeOutputEditors: true },
) => {
	const input = {
		workspaceId,
		status: "active" as const,
		limit: WHOLE_LIST_PAGE,
		...options,
	};
	const { list } = osApi.osWorkspaces.gadgets;
	return osQuery.osWorkspaces.gadgets.list.queryOptions({
		input,
		queryFn: async ({ signal }) =>
			everyPage(await list(input, { signal }), (offset) =>
				list({ ...input, offset }, { signal }),
			),
	});
};

export const canvasOutputsQueryOptions = (workspaceId: string) => {
	const input = { workspaceId, limit: WHOLE_LIST_PAGE };
	const { list } = osApi.osWorkspaces.outputs;
	return osQuery.osWorkspaces.outputs.list.queryOptions({
		input,
		queryFn: async ({ signal }) =>
			everyPage(await list(input, { signal }), (offset) =>
				list({ ...input, offset }, { signal }),
			),
	});
};

/** Folder paths in use in a workspace's file list, for the folder picker. */
export const workspaceOutputFoldersQueryOptions = (
	workspaceId: string,
	activeOnly?: true,
) =>
	osQuery.osWorkspaces.outputs.listFolders.queryOptions({
		input: { workspaceId, ...(activeOnly && { activeOnly }) },
	});

export const workspaceResourcesQueryOptions = (
	workspaceId: string,
	slots?: string[],
) => {
	const input = {
		workspaceId,
		status: "active" as const,
		limit: WHOLE_LIST_PAGE,
		...(slots ? { slots } : {}),
	};
	const { list } = osApi.osWorkspaces.resources;
	return osQuery.osWorkspaces.resources.list.queryOptions({
		input,
		queryFn: async ({ signal }) =>
			everyPage(await list(input, { signal }), (offset) =>
				list({ ...input, offset }, { signal }),
			),
	});
};

export const workspaceSchedulesQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.schedules.list.queryOptions({
		input: { workspaceId },
	});

/** The dry-run backfill: skills this workspace's own data says run it. */
export const workspaceSkillSuggestionsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.schedules.linkFactorySkills.queryOptions({
		input: { workspaceId, dryRun: true },
	});

export const workspaceWorkProjectsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.work.listProjects.queryOptions({
		meta: LIVE_QUERY_META,
		input: { workspaceId, status: "active", limit: 100 },
	});

export const workspaceWorkOfferProjectsQueryOptions = (
	workspaceId: string,
	forRun?: true,
) =>
	osQuery.osWorkspaces.work.listOfferProjects.queryOptions({
		input: { workspaceId, ...(forRun ? { forRun } : {}) },
	});

/** Governed share links for one exact resource. */
/** Who has access to a workspace, and its active share links. */
export const workspaceCollaboratorsQueryOptions = (workspaceId: string) =>
	osQuery.osCollaborators.list.queryOptions({ input: { workspaceId } });

/** People in the caller's organization whose name or email contains `query`. */
export const inviteSuggestionsQueryOptions = (query: string) =>
	osQuery.osCollaborators.suggestPeople.queryOptions({ input: { query } });

/** The signed-in person's own id and name in a workspace. */
export const workspacePresenceQueryOptions = (workspaceId: string) =>
	osQuery.osCollaborators.presence.queryOptions({ input: { workspaceId } });

/** Workspaces other people shared with the caller, once opened. */
export const sharedWorkspacesQueryOptions = () =>
	osQuery.osCollaborators.listShared.queryOptions({ input: {} });

/** Files and apps other people shared with this person by name. */
export const sharesReceivedQueryOptions = (
	input: ClientInput<typeof osApi.osShares.shares.received> = {},
) => ({
	...osQuery.osShares.shares.received.queryOptions({ input }),
	staleTime: 30_000,
	retry: false,
});

export const osPublicLinksQueryOptions = () =>
	osQuery.osShares.shares.publicLinks.queryOptions({ input: {} });

export const osSharesQueryOptions = (
	input: ClientInput<typeof osApi.osShares.shares.list>,
) => osQuery.osShares.shares.list.queryOptions({ input });

/** The signed-in reviewer's own feedback on an app's active review batch. */
export const gadgetReviewQueryOptions = (
	workspaceId: string,
	gadgetId: string,
) =>
	osQuery.osShares.reviews.getForGadget.queryOptions({
		input: { workspaceId, gadgetId },
	});

/** The people invited to one permanent link. */
export const shareInviteesQueryOptions = (shareId: string) =>
	osQuery.osShares.shares.invitees.list.queryOptions({ input: { shareId } });

export const collaborationProposalsQueryOptions = (
	input: ClientInput<typeof osApi.osWorkspaces.collaboration.list>,
) => osQuery.osWorkspaces.collaboration.list.queryOptions({ input });

export const blueprintDetailQueryOptions = (blueprintId: string) =>
	osQuery.osWorkspaces.blueprints.get.queryOptions({ input: { blueprintId } });

export const blueprintRevisionsQueryOptions = (blueprintId: string) =>
	osQuery.osWorkspaces.blueprints.revisions.queryOptions({
		input: { blueprintId },
	});

export const blueprintGalleryQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.blueprints.gallery.queryOptions({ input: { limit } });

/** Search every workspace page within the canonical workspace domain. */
export const commandPaletteWorkspacesQueryOptions = (
	limit: number,
	buildOnly?: true,
) =>
	osQuery.osWorkspaces.workspaces.list.infiniteOptions({
		input: (offset: number) => ({
			status: "active",
			limit,
			offset,
			...(buildOnly ? { buildOnly } : {}),
		}),
		initialPageParam: 0,
		getNextPageParam: (page, _pages, offset) =>
			page.truncated ? offset + page.items.length : undefined,
	});

/** The newest files, or the best Quick search matches. */
export const commandPaletteOutputLibraryQueryOptions = (
	limit: number,
	search?: string,
	creation?: SearchCreation,
) =>
	osQuery.osWorkspaces.outputs.library.queryOptions({
		input: {
			status: "active",
			limit,
			search,
			recoverSearch: search ? true : undefined,
			...creation,
		},
	});

export const commandPaletteWorkspaceOutputsQueryOptions = (
	workspaceId: string,
) =>
	osQuery.osWorkspaces.outputs.list.infiniteOptions({
		input: (offset: number) => ({
			workspaceId,
			status: "active",
			limit: CANVAS_RESOURCE_LIST_LIMIT,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset ?? undefined,
	});

export const commandPaletteWorkspaceAppsQueryOptions = (workspaceId: string) =>
	osQuery.osWorkspaces.gadgets.list.infiniteOptions({
		input: (offset: number) => ({
			workspaceId,
			status: "active",
			limit: CANVAS_RESOURCE_LIST_LIMIT,
			offset,
		}),
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset ?? undefined,
	});

export const workspaceAppSearchQueryOptions = (query: string, limit: number) =>
	osQuery.osWorkspaces.gadgets.search.queryOptions({ input: { query, limit } });

/** Apps in the workspaces this person can see, the last changed first. */
export const recentWorkspaceAppsQueryOptions = (limit: number) =>
	osQuery.osWorkspaces.gadgets.search.queryOptions({
		input: { limit },
		meta: LIVE_QUERY_META,
	});

/** Change records for a time range, paged by `nextAfterSequence`. */
export const workspaceChangeRecordsInfiniteOptions = (
	workspaceId: string,
	range: { from: string; until: string },
	limit: number,
) =>
	osQuery.osWorkspaces.workspaces.changeRecords.infiniteOptions({
		input: (afterSequence: number | undefined) => ({
			workspaceId,
			...range,
			limit,
			...(afterSequence === undefined ? {} : { afterSequence }),
		}),
		initialPageParam: undefined as number | undefined,
		getNextPageParam: (page) => page.nextAfterSequence ?? undefined,
	});
