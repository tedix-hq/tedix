import {
	hasWords,
	searchPhraseMatcher,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import type { SearchWorkCompletion } from "@tedix/api-contract/schemas/work-item-list-input";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
	PALETTE_CHAT_LIMIT,
	PALETTE_LIST_LIMIT,
	PALETTE_RUNS_LIMIT,
} from "@/components/os-command-palette-search";
import { osQuery } from "@/lib/os-query-options";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { membersListQueryOptions } from "@/lib/query-options/admin";
import { appListQueryOptions } from "@/lib/query-options/apps";
import {
	skillCatalogQueryOptions,
	skillRunHistoryQueryOptions,
} from "@/lib/query-options/skills";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { workspaceChatSearchOptions } from "@/lib/query-options/workspace-chat-search";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import {
	canvasOutputLibraryQueryOptions,
	commandPaletteOutputLibraryQueryOptions,
	commandPaletteWorkspaceAppsQueryOptions,
	commandPaletteWorkspaceOutputsQueryOptions,
	commandPaletteWorkspacesQueryOptions,
	sharesReceivedQueryOptions,
	workspaceAppSearchQueryOptions,
	workspaceDetailQueryOptions,
	workspaceOutputFoldersQueryOptions,
	workspacePreferencesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { OS_COPY } from "@/shared/os-copy";
import {
	matchAppStarters,
	withBuiltinAppStarters,
	useAppStarterCatalog,
} from "./use-app-starter-catalog";

function useLoadPalettePages(
	enabled: boolean,
	{
		hasNextPage,
		isFetching,
		isFetchNextPageError,
		fetchNextPage,
	}: {
		hasNextPage: boolean;
		isFetching: boolean;
		isFetchNextPageError: boolean;
		fetchNextPage: () => Promise<unknown>;
	},
) {
	useEffect(() => {
		if (enabled && hasNextPage && !isFetching && !isFetchNextPageError) {
			void fetchNextPage();
		}
	}, [enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
}

export function useCommandPaletteSources({
	open,
	query,
	currentWorkspaceId,
	organizationId,
	creation,
	completion,
}: {
	open: boolean;
	query: string;
	organizationId: string | undefined;
	currentWorkspaceId: string | undefined;
	creation?: SearchCreation;
	completion?: SearchWorkCompletion;
}) {
	const commandsOnly = query.startsWith(">");
	const searchQuery = commandsOnly ? query.slice(1) : query;
	const filtering = !commandsOnly && !!(creation || completion);
	const finishedOnly = filtering && !!completion;
	const lookupText = commandsOnly ? "" : searchWords(searchQuery).join(" ");
	const [debouncedLookup, setDebouncedLookup] = useState("");
	useEffect(() => {
		if (!open || !lookupText) {
			setDebouncedLookup("");
			return;
		}
		const timer = window.setTimeout(() => setDebouncedLookup(lookupText), 120);
		return () => window.clearTimeout(timer);
	}, [open, lookupText]);
	const lookupReady = open && !!lookupText && lookupText === debouncedLookup;
	const unfilteredLookupReady = lookupReady && !filtering;
	const canSearchWork = !!lookupText && lookupText.length <= 200;
	const canSearchTerms = canSearchWork && lookupText.split(" ").length <= 12;
	// One or two letters occur in almost every message and memory.
	const canSearchChats = canSearchWork && lookupText.length >= 3;
	const canSearchBrain = canSearchChats;
	// The skill and app lists take at most 120 characters.
	const canSearchNames = canSearchTerms && lookupText.length <= 120;
	const searchingStarters = open && !filtering && Boolean(lookupText);
	const starterCatalog = useAppStarterCatalog(searchingStarters);
	const filtersReady =
		open && filtering && (!lookupText || (lookupReady && canSearchWork));
	const creationReady = filtersReady && !finishedOnly;
	const searchDatedHome = creationReady && !creation?.maker;
	const searchingFiles =
		!finishedOnly && (creationReady || (lookupReady && canSearchWork));
	const isWorkId = /^[0-9a-f-]{6,36}$/.test(lookupText);
	const workspaces = useInfiniteQuery({
		...commandPaletteWorkspacesQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	useLoadPalettePages(open, workspaces);
	const folderWorkspaces =
		open && !filtering && canSearchWork && !workspaces.isError
			? (workspaces.data?.pages.flatMap((page) => page.items) ?? [])
			: [];
	const workspaceFolders = useQueries({
		queries: folderWorkspaces.map(({ id }) =>
			workspaceOutputFoldersQueryOptions(id, true),
		),
	});
	const findFolder = searchPhraseMatcher(lookupText);
	const folders = folderWorkspaces.flatMap((workspace, index) => {
		const result = workspaceFolders[index];
		return result?.isSuccess && !result.isFetching
			? result.data.items
					.filter((path) => hasWords(path, lookupText) || findFolder(path))
					.map((path) => ({ workspace, path }))
			: [];
	});
	const outputs = useQuery({
		...(currentWorkspaceId && !searchingFiles && !filtering
			? canvasOutputLibraryQueryOptions(currentWorkspaceId)
			: commandPaletteOutputLibraryQueryOptions(
					PALETTE_LIST_LIMIT,
					searchingFiles ? lookupText : undefined,
					filtering ? creation : undefined,
				)),
		enabled: filtering
			? creationReady
			: open && (!currentWorkspaceId || !commandsOnly),
		staleTime: searchingFiles ? 0 : 30_000,
	});
	const sharesReceived = useQuery({
		...sharesReceivedQueryOptions(),
		enabled: unfilteredLookupReady && canSearchNames,
	});
	const apps = useQuery({
		...appListQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open && !currentWorkspaceId,
		staleTime: 30_000,
	});
	const foundApps = useQuery({
		...appListQueryOptions(PALETTE_LIST_LIMIT, lookupText),
		enabled: unfilteredLookupReady && canSearchNames && !currentWorkspaceId,
	});
	const workContent = useQuery({
		...osQuery.workItems.searchContent.queryOptions({
			input: {
				query: lookupText,
				limit: PALETTE_LIST_LIMIT,
				creation: filtering ? creation : undefined,
				completion: filtering ? completion : undefined,
			},
			meta: LIVE_QUERY_META,
		}),
		enabled: filtering ? filtersReady : lookupReady && canSearchWork,
	});
	const workTitles = useQuery({
		...workItemListQueryOptions({
			titleContains: lookupText,
			limit: PALETTE_LIST_LIMIT,
		}),
		enabled: unfilteredLookupReady && canSearchWork,
	});
	const workIds = useQuery({
		...workItemListQueryOptions({
			idPrefix: lookupText,
			limit: PALETTE_LIST_LIMIT,
		}),
		enabled: unfilteredLookupReady && isWorkId,
	});
	const taskItems = new Map(
		(unfilteredLookupReady
			? [
					...(canSearchWork ? (workTitles.data?.data ?? []) : []),
					...(isWorkId ? (workIds.data?.data ?? []) : []),
				]
			: []
		).map((item) => [item.id, item]),
	);
	const taskMatches = (
		filtering ? filtersReady : unfilteredLookupReady && canSearchWork
	)
		? (workContent.data ?? [])
		: [];
	const contentOnlyIds = [
		...new Set(taskMatches.map((match) => match.workItemId)),
	]
		.filter((id) => !taskItems.has(id))
		.sort();
	const contentTasks = useQuery({
		...osQuery.workItems.getMany.queryOptions({
			input: { ids: contentOnlyIds },
			meta: LIVE_QUERY_META,
		}),
		enabled: contentOnlyIds.length > 0,
		retry: false,
	});
	const workspaceByTask = new Map(
		[...taskItems.values(), ...(contentTasks.data?.items ?? [])].map((item) => [
			item.id,
			item.workspaceId ?? undefined,
		]),
	);
	const taskWorkspaceIds = [
		...new Set([...workspaceByTask.values()].filter((id) => id !== undefined)),
	];
	// Resolve names through the normal workspace read, which also checks access
	// to private workspaces. Search hits alone do not grant that access.
	const taskWorkspaces = useQueries({
		queries: taskWorkspaceIds.map((id) => ({
			...workspaceDetailQueryOptions(id),
			retry: false,
		})),
	});
	const workspaceLabels = new Map(
		taskWorkspaceIds.map((id, index) => {
			const query = taskWorkspaces[index]!;
			return [
				id,
				query.isSuccess
					? query.data.workspace.name
					: query.isPending
						? OS_COPY.work.workspaceLoading
						: OS_COPY.work.workspaceUnavailable,
			];
		}),
	);
	const taskWorkspaceLabel = (taskId: string) => {
		const workspaceId = workspaceByTask.get(taskId);
		if (workspaceId) return workspaceLabels.get(workspaceId);
		if (workspaceByTask.has(taskId)) return OS_COPY.work.noWorkspace;
		return contentTasks.isPending
			? OS_COPY.work.workspaceLoading
			: OS_COPY.work.workspaceUnavailable;
	};
	const tedis = useQuery({
		...tediRosterQueryOptions(PALETTE_LIST_LIMIT, { search: lookupText }),
		enabled: unfilteredLookupReady && canSearchTerms,
	});
	// Agent seats share this list, so ask for more than the people shown.
	const people = useQuery({
		...membersListQueryOptions({
			organizationId: organizationId ?? "",
			search: lookupText,
			limit: PALETTE_LIST_LIMIT * 4,
		}),
		enabled: unfilteredLookupReady && canSearchWork && !!organizationId,
	});
	// Chats in workspaces, by title.
	const recentChats = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({
			input: { limit: 100 },
		}),
		enabled: open,
		staleTime: 30_000,
	});
	const personal = useQuery({
		...osQuery.osWorkspaces.workspaces.personal.queryOptions({
			input: { create: false, defaultChats: true },
		}),
		enabled: open && !!organizationId,
	});
	// Only orders workspaces; when it cannot be read they keep their given order.
	const preferences = useQuery({
		...workspacePreferencesQueryOptions(),
		enabled: open,
		staleTime: 30_000,
	});
	const lastOpenedAt = useMemo(
		() =>
			new Map(
				(preferences.data?.items ?? []).flatMap((preference) =>
					preference.lastOpenedAt
						? [[preference.workspaceId, preference.lastOpenedAt] as const]
						: [],
				),
			),
		[preferences.data],
	);
	const personalWorkspace = personal.data?.workspace;
	const chatWorkspaces = new Map<string, string>();
	if (currentWorkspaceId) chatWorkspaces.set(currentWorkspaceId, "Workspace");
	if (personalWorkspace)
		chatWorkspaces.set(personalWorkspace.id, personalWorkspace.name);
	for (const chat of recentChats.data?.chats ?? [])
		chatWorkspaces.set(chat.workspaceId, chat.workspaceName);
	// Then the workspaces where the person has no chat of their own yet, the
	// ones they opened last first.
	for (const workspace of [
		...(workspaces.data?.pages.flatMap((page) => page.items) ?? []),
	].sort((left, right) =>
		(lastOpenedAt.get(right.id) ?? "").localeCompare(
			lastOpenedAt.get(left.id) ?? "",
		),
	))
		if (!chatWorkspaces.has(workspace.id))
			chatWorkspaces.set(workspace.id, workspace.name);
	const searchWorkspaceChats = filtering
		? creationReady && (!creation?.maker || creation.maker.kind === "tedi")
		: lookupReady && canSearchChats;
	const searchedWorkspaces = searchWorkspaceChats
		? [...chatWorkspaces].slice(0, PALETTE_LIST_LIMIT)
		: [];
	const workspaceChats = useQueries({
		queries: searchedWorkspaces.map(([workspaceId]) => ({
			...workspaceChatSearchOptions(
				organizationId,
				workspaceId,
				lookupText,
				filtering ? creation : undefined,
			),
			staleTime: 30_000,
			retry: false,
		})),
	});
	const workspaceChatHits = searchedWorkspaces.flatMap(
		([workspaceId, workspaceName], index) =>
			(workspaceChats[index]?.data ?? []).flatMap((hit) =>
				hit.match
					? [
							{
								...hit,
								id: tediChatConversationId(workspaceId, hit.id),
								workspaceName,
							},
						]
					: [],
			),
	);
	// Other chats, by title and by what was said in them.
	const chats = useQuery({
		...osQuery.kernelRuntime.listConversations.queryOptions({
			input: {
				search: lookupText,
				limit: PALETTE_CHAT_LIMIT,
				excludeAutomated: true,
			},
		}),
		enabled: unfilteredLookupReady && canSearchChats,
	});
	const datedHome = useInfiniteQuery({
		...osQuery.kernelRuntime.listConversations.infiniteOptions({
			input: (cursor: string | undefined) => ({
				search: lookupText,
				excludeAutomated: true,
				limit: PALETTE_CHAT_LIMIT,
				cursor,
				answerCreated: {
					createdFrom: creation?.createdFrom,
					createdBefore: creation?.createdBefore,
				},
			}),
			initialPageParam: undefined,
			getNextPageParam: (page, pages) =>
				pages.reduce((count, entry) => count + entry.conversations.length, 0) <
				PALETTE_CHAT_LIMIT
					? (page.nextCursor ?? undefined)
					: undefined,
		}),
		enabled: searchDatedHome,
	});
	useLoadPalettePages(searchDatedHome, datedHome);
	const facts = useQuery({
		...osQuery.memoryGraph.browse.queryOptions({
			input: {
				view: "observations",
				search: lookupText,
				limit: PALETTE_LIST_LIMIT,
				offset: 0,
			},
		}),
		enabled: unfilteredLookupReady && canSearchBrain,
	});
	const decisions = useQuery({
		...osQuery.rationaleRecords.list.queryOptions({
			input: { search: lookupText, limit: PALETTE_LIST_LIMIT },
		}),
		enabled: unfilteredLookupReady && canSearchBrain,
	});
	const installedApps = useQuery({
		...workspaceAppSearchQueryOptions(lookupText, PALETTE_LIST_LIMIT),
		enabled: unfilteredLookupReady && canSearchTerms,
	});
	const workspaceOutputs = useInfiniteQuery({
		...commandPaletteWorkspaceOutputsQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId,
		staleTime: 0,
	});
	const workspaceApps = useInfiniteQuery({
		...commandPaletteWorkspaceAppsQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId,
		staleTime: 0,
	});
	const workspaceResources = useQuery({
		...workspaceResourcesQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId && !commandsOnly,
		staleTime: 30_000,
	});
	const searchingWorkspace =
		!!currentWorkspaceId &&
		!filtering &&
		!commandsOnly &&
		searchQuery.trim() !== "";
	useLoadPalettePages(open && searchingWorkspace, workspaceOutputs);
	useLoadPalettePages(open && searchingWorkspace, workspaceApps);
	const skills = useQuery({
		...skillCatalogQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	const foundSkills = useQuery({
		...skillCatalogQueryOptions({
			limit: PALETTE_LIST_LIMIT,
			query: lookupText,
		}),
		enabled: unfilteredLookupReady && canSearchNames,
	});
	const runs = useQuery({
		...skillRunHistoryQueryOptions(PALETTE_RUNS_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	const searchingNames = lookupReady && canSearchNames;
	const resources = filtering
		? [
				...(finishedOnly ? [] : [{ label: "Workspaces", query: workspaces }]),
				...(filtersReady ? [{ label: "Tasks", query: workContent }] : []),
				...(creationReady
					? [
							{ label: "Files", query: outputs },
							...(searchDatedHome
								? [{ label: "Home answers", query: datedHome }]
								: []),
							...workspaceChats.map((query, index) => ({
								label: `Chats in ${searchedWorkspaces[index]?.[1] ?? "workspace"}`,
								query,
							})),
						]
					: []),
			]
		: [
				{ label: "Workspaces", query: workspaces },
				...workspaceFolders.map((query, index) => ({
					label: `Folders in ${folderWorkspaces[index]?.name ?? "workspace"}`,
					query,
				})),
				{
					label: OS_COPY.navigation.outputs,
					query: currentWorkspaceId ? workspaceOutputs : outputs,
				},
				...(currentWorkspaceId && searchingFiles
					? [{ label: "Files in other workspaces", query: outputs }]
					: []),
				{
					label: "Apps",
					query: currentWorkspaceId
						? workspaceApps
						: searchingNames
							? foundApps
							: apps,
				},
				...(currentWorkspaceId
					? [{ label: "Workspace app bindings", query: workspaceResources }]
					: []),
				{ label: "Skills", query: searchingNames ? foundSkills : skills },
				{ label: "Recent runs", query: runs },
				{ label: "Recent chats", query: recentChats },
				...(searchingStarters
					? [{ label: "Workspace app starters", query: starterCatalog.query }]
					: []),
				...(lookupReady && canSearchChats
					? [
							{ label: "Chats", query: chats },
							...workspaceChats.map((query, index) => ({
								label: `Chats in ${searchedWorkspaces[index]?.[1] ?? "workspace"}`,
								query,
							})),
						]
					: []),
				...(lookupReady && canSearchBrain
					? [
							{ label: "Facts", query: facts },
							{ label: "Decisions", query: decisions },
						]
					: []),
				...(lookupReady && canSearchWork
					? [
							{ label: "Tasks", query: workTitles },
							{ label: "Task descriptions and comments", query: workContent },
							...(organizationId ? [{ label: "People", query: people }] : []),
						]
					: []),
				...(lookupReady && isWorkId
					? [{ label: "Work IDs", query: workIds }]
					: []),
				...(lookupReady && canSearchTerms
					? [
							{ label: "Tedis", query: tedis },
							{ label: "Workspace apps", query: installedApps },
						]
					: []),
			];
	const loadingResources =
		!commandsOnly &&
		((canSearchWork && !lookupReady) ||
			(searchDatedHome && datedHome.hasNextPage && !datedHome.isError) ||
			(!finishedOnly &&
				canSearchWork &&
				workspaces.hasNextPage &&
				!workspaces.isError) ||
			resources.some(({ query }) => query.isPending) ||
			(searchingStarters && starterCatalog.loading) ||
			(searchingWorkspace &&
				[workspaceOutputs, workspaceApps].some(
					(query) => query.hasNextPage && !query.isError,
				)));
	const failedResources = commandsOnly
		? []
		: resources.filter(({ query }) => query.isError);
	const [retryingResources, setRetryingResources] = useState<
		{ label: string; cached: boolean }[]
	>([]);
	const unavailableResources = retryingResources.length
		? retryingResources
		: failedResources.map(({ label, query }) => ({
				label,
				cached: query.data !== undefined,
			}));
	const retrying =
		retryingResources.length > 0 ||
		failedResources.some(({ query }) => query.isFetching);
	const retryFailedResources = () => {
		if (!open || retrying || failedResources.length === 0) return;
		setRetryingResources(unavailableResources);
		void Promise.allSettled(
			failedResources.map(({ query }) =>
				"isFetchNextPageError" in query && query.isFetchNextPageError
					? query.fetchNextPage({ cancelRefetch: false })
					: query.refetch({ cancelRefetch: false }),
			),
		).then(() => setRetryingResources([]));
	};
	return {
		taskItems,
		taskMatches,
		taskWorkspaceLabel,
		commandsOnly,
		filtering,
		searchingFiles,
		datedHomeHits:
			searchDatedHome && !datedHome.isError
				? (datedHome.data?.pages
						.flatMap((page) => page.conversations)
						.slice(0, PALETTE_CHAT_LIMIT) ?? [])
				: [],
		searchQuery,
		appStarters: searchingStarters
			? matchAppStarters(
					withBuiltinAppStarters(starterCatalog.starters),
					searchQuery,
				)
			: [],
		lookupReady,
		canSearchWork,
		canSearchTerms,
		canSearchChats,
		canSearchBrain,
		canSearchNames,
		lookupText,
		facts,
		decisions,
		chats,
		recentChats,
		workspaceChatHits,
		workspaces,
		outputs,
		folders,
		apps,
		foundApps,
		sharesReceived,
		tedis,
		people,
		installedApps,
		workspaceOutputs,
		workspaceApps,
		workspaceResources,
		skills,
		foundSkills,
		runs,
		lastOpenedAt,
		resources,
		/** More workspaces than one search reads the chats of. */
		chatsPartlySearched:
			searchedWorkspaces.length > 0 &&
			(chatWorkspaces.size > searchedWorkspaces.length ||
				workspaces.hasNextPage),
		loadingResources,
		unavailableResources,
		retrying,
		retryFailedResources,
	};
}
