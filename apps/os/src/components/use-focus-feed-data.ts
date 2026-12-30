import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ActivityFeedConfig } from "@tedix/api-contract/schemas/os-activity-feed";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import { EMPTY_FEED_PREFERENCES } from "@tedix/api-contract/utils/activity-feed";
import {
	FOCUS_HISTORY_SURFACES,
	focusSelection,
	rankFocusFeed,
} from "@tedix/api-contract/utils/focus-feed";
import { feedStoryActor } from "@tedix/api-contract/utils/feed-story";
import { matchesCardSource } from "@/lib/card-source-filter";
import type { ActivityWho } from "@/lib/feed-timeline";
import { osQuery } from "@/lib/os-query-options";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { projectNameQueryOptions } from "@/lib/query-options/projects";
import { useDecisionInbox } from "@/lib/use-decision-inbox";
import { useTediNames } from "@/lib/use-tedi-names";
import { useVisibleCardSources } from "@/lib/use-visible-card-sources";
import { workRefreshOptions } from "@/lib/work-refresh";
import type { FeedSourceState } from "./activity-feed-sources";
import {
	FeedBesideNeedsYou,
	type ActivityFeedFilter,
} from "./focus-feed-filters";
import {
	filterChronologicalFeed,
	groupFocusFeed,
	normalizeFocusFeedItems,
	normalizeWorkFeedItems,
	projectChangesSinceLook,
} from "./focus-feed-normalization";
import { useFocusFeedFeedback } from "./use-focus-feed-feedback";

// Bound the reads a single click can start in a sparse history.
const EARLIER_PAGE_ROUNDS = 4;

export function useFocusFeedData({
	config,
	postsPerPage,
	projectId,
	day,
	filter,
	who,
	actor,
	cardSource,
	overview,
	timeline,
}: {
	config: ActivityFeedConfig;
	postsPerPage?: number;
	projectId?: string;
	day?: string;
	filter: ActivityFeedFilter;
	who: ActivityWho;
	actor: string;
	cardSource: string;
	overview: boolean;
	timeline: boolean;
}) {
	const cache = useQueryClient();
	const names = useTediNames();
	const besideNeedsYou = useContext(FeedBesideNeedsYou);
	const [sources, setSources] = useState<Record<string, FeedSourceState>>({});
	const [request, setRequest] = useState(0);
	const [search, setSearch] = useState<{
		scope: string;
		firstRequest: number;
		existingIds: ReadonlySet<string>;
	}>();
	const [sparseScope, setSparseScope] = useState<string>();
	const [now, setNow] = useState(() => new Date());
	const [handledOpen, setHandledOpen] = useState(false);
	const [heldOpen, setHeldOpen] = useState(false);
	const [localEvents, setLocalEvents] = useState<LearningInteractionEvent[]>(
		[],
	);
	const onEvent = useCallback((event: LearningInteractionEvent) => {
		setLocalEvents((old) => [...old, event]);
	}, []);
	const model = useQuery({
		...osQuery.learningFeedback.model.queryOptions({ input: {} }),
		...workRefreshOptions,
	});
	const preferences = useQuery({
		...userPreferencesQueryOptions(),
		...workRefreshOptions,
	});
	const [historyReady, setHistoryReady] = useState(false);
	const history = useQuery({
		...osQuery.learningFeedback.listInteractions.queryOptions({
			input: {
				scopeKind: "personal",
				limit: 200,
				surfaces: FOCUS_HISTORY_SURFACES,
			},
		}),
		...workRefreshOptions,
		enabled: !overview || historyReady,
	});
	const storedPrefs =
		preferences.data?.preferences.activityFeed ?? EMPTY_FEED_PREFERENCES;
	const prefs =
		overview && preferences.data?.preferences.activityOverviewScope === "all"
			? { ...storedPrefs, projectIds: [] }
			: storedPrefs;
	const [pages, setPages] = useState(1);
	const postLimit =
		pages *
		(postsPerPage ?? (overview ? (config.postsPerPage ?? 6) : Infinity));
	const events = useMemo(
		() => [
			...new Map(
				[...(history.data?.events ?? []), ...localEvents].map((e) => [e.id, e]),
			).values(),
		],
		[history.data, localEvents],
	);
	const decisions = useDecisionInbox(
		DecisionDeckConfigSchema.parse({
			version: 1,
			projectId,
		}),
		"all",
	);
	const factories = useVisibleCardSources(
		config.factorySources,
		(f) => f.source.workspaceId,
	);
	const onUpdate = useCallback(
		(id: string, state: FeedSourceState) =>
			setSources((old) => ({ ...old, [id]: state })),
		[],
	);
	useEffect(() => {
		const id = setInterval(() => setNow(new Date()), 60000);
		return () => clearInterval(id);
	}, []);
	const projects = config.projects.filter(
		(p) =>
			!projectId || (p.id === projectId && config.scope !== "organization"),
	);
	const feedActor = who === "tedis" ? who : undefined;
	const historyScopes = [
		...(config.scope === "organization" ? [projectId] : []),
		...projects.map((p) => p.id),
	];
	const historyReaders = historyScopes.map((scope) => ({
		projectId: scope,
		sourceId: `${feedActor ?? "all"}:${scope ?? "organization"}`,
	}));
	const historySourceIds = historyReaders.map(({ sourceId }) => sourceId);
	const sourceIds = [
		...(config.today ? ["today-receipts"] : []),
		...historySourceIds,
		...factories.sources.map(
			(f) => `factory-${f.source.workspaceId}-${f.source.label}`,
		),
	];
	const sourceSettled =
		(!sourceIds.length && !factories.pending) ||
		sourceIds.some((id) => sources[id] && !sources[id].loading);
	useEffect(() => {
		if (!overview || !sourceSettled || historyReady) return;
		// Give the source rows a paint before starting personal history reads.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => setHistoryReady(true));
		});
		return () => cancelAnimationFrame(frame);
	}, [overview, sourceSettled, historyReady]);
	const factoryOrigins = new Map(
		factories.sources.map((f) => [
			`factory-${f.source.workspaceId}-${f.source.label}`,
			{ factory: f.source.label, workspaceId: f.source.workspaceId },
		]),
	);
	const workItems = normalizeWorkFeedItems(
		events,
		decisions.requests,
		decisions.work,
		decisions.approvals?.data?.data ?? [],
		now,
	);
	const {
		items,
		all,
		rankable: everything,
	} = normalizeFocusFeedItems({
		sources,
		sourceIds,
		factoryOrigins,
		cardSource,
		workItems,
		projectId,
		config,
	});
	const rankable = besideNeedsYou
		? everything.filter(
				(item) =>
					!item.needsAction ||
					(item.kind !== "decision" && item.kind !== "approval"),
			)
		: everything;
	const actors = [
		...new Set(all.map((item) => feedStoryActor(item, names))),
	].sort((a, b) => a.localeCompare(b));
	const timeZone =
		config.today?.timeZone ?? model.data?.config.timezone ?? "UTC";
	const chronological = filterChronologicalFeed(
		all,
		filter,
		who,
		actor ? (item) => feedStoryActor(item, names) === actor : undefined,
		day,
		timeZone,
	);
	const ranked = rankFocusFeed(
		rankable,
		config,
		prefs,
		now,
		model.data,
		events,
	);
	const selection = focusSelection(
		ranked,
		events,
		now,
		model.data,
		!!config.today,
		prefs,
	);
	const {
		budgetReady,
		problems,
		needs,
		updates,
		selectedIds,
		held,
		handled,
		waiting,
		posts,
	} = groupFocusFeed(ranked, selection, prefs, now);
	const states = sourceIds.map((id) => sources[id]);
	const loading =
		factories.pending ||
		sourceIds.some(
			(id) => id !== "today-receipts" && (!sources[id] || sources[id].loading),
		) ||
		preferences.isPending ||
		history.isPending ||
		model.isPending ||
		decisions.queuePending;
	const failed =
		factories.failed ||
		states.some((s) => s?.failed) ||
		preferences.isError ||
		history.isError ||
		model.isError ||
		decisions.queueFailed;
	// The decision inbox is a bounded snapshot of open requests, not a Work
	// history cursor. Its truncation still matters to feed selection below.
	const historySources = matchesCardSource(cardSource, null)
		? historySourceIds.map((id) => sources[id])
		: [];
	const more = historySources.some((source) => source?.more);
	const historyFailed = historySources.some((source) => source?.failed);
	const searching = search !== undefined;
	const searchScope = JSON.stringify([
		filter,
		who,
		actor,
		day,
		timeZone,
		cardSource,
		projectId,
		...historySourceIds,
	]);
	const searchPending = historySources.some(
		(source) =>
			!source ||
			source.loading ||
			(source.more && source.settledRequest !== request),
	);
	const foundMatch =
		search && chronological.some(({ id }) => !search.existingIds.has(id));
	useEffect(() => {
		if (!search) return;
		if (search.scope !== searchScope) {
			setSearch(undefined);
			return;
		}
		if (searchPending) return;
		if (!timeline || historyFailed || !more || foundMatch) {
			setSearch(undefined);
			return;
		}
		if (request - search.firstRequest + 1 < EARLIER_PAGE_ROUNDS) {
			setRequest(request + 1);
			return;
		}
		setSparseScope(searchScope);
		setSearch(undefined);
	}, [
		search,
		searchScope,
		searchPending,
		request,
		timeline,
		historyFailed,
		more,
		foundMatch,
	]);
	const historyAtStart =
		timeline &&
		!searching &&
		historySources.length > 0 &&
		historySources.every(
			(source) => source && !source.loading && !source.failed && !source.more,
		);
	const visibleUpdates = updates.slice(0, postLimit);
	const updateCount = overview
		? posts.length
		: timeline
			? chronological.length
			: updates.length;
	const visible = overview
		? posts.slice(0, postLimit)
		: timeline
			? chronological.slice(0, postLimit).map((i) => ({
					...i,
					score: 0,
					unseen: false,
					deadline: false,
					factors: {},
				}))
			: [
					...problems,
					...needs,
					...visibleUpdates,
					...(heldOpen ? waiting : []),
					...(handledOpen ? handled : []),
				];
	const configuredProjectLabel = (id: string) =>
		config.projects.find((project) => project.id === id)?.label;
	const projectIds = new Set<string>();
	for (const { projectId } of visible) {
		if (projectId && configuredProjectLabel(projectId) === undefined)
			projectIds.add(projectId);
	}
	const projectNameEntries = useQueries({
		queries: Array.from(projectIds, projectNameQueryOptions),
		combine: (results) =>
			results.flatMap(({ data }) =>
				data?.name ? [[data.id, data.name] as const] : [],
			),
	});
	const projectNames = new Map(projectNameEntries);
	const projectLabel = (id: string | null) =>
		id ? (configuredProjectLabel(id) ?? projectNames.get(id)) : undefined;

	const { status, busy, session, signal, react, work } = useFocusFeedFeedback({
		filter,
		overview,
		timeline,
		loading,
		failed,
		more: more || decisions.more,
		budgetReady,
		selection,
		ranked,
		held,
		selectedIds,
		events,
		now,
		model: model.data,
		hasToday: Boolean(config.today),
		onEvent,
	});

	const changesSinceLook = config.today
		? projectChangesSinceLook(events, all)
		: undefined;

	const showMoreUpdates = () => setPages((page) => page + 1);
	return {
		status,
		request,
		onUpdate,
		historyReaders,
		feedActor,
		factories,
		changesSinceLook,
		readNotice: {
			failed,
			partial: visible.length > 0,
			errors: [
				preferences.error ?? preferences.failureReason,
				history.error ?? history.failureReason,
				model.error ?? model.failureReason,
				decisions.inbox.error ?? decisions.inbox.failureReason,
			],
			retrying:
				preferences.isFetching ||
				history.isFetching ||
				model.isFetching ||
				decisions.inbox.isFetching,
			retry: () =>
				cache.refetchQueries({
					type: "active",
					predicate: (query) => query.state.status === "error",
				}),
		},
		list: {
			actors,
			visible,
			problems,
			needs,
			visibleUpdates,
			hasUpdates: updates.length > 0,
			handled,
			waiting,
			heldOpen,
			handledOpen,
			setHeldOpen,
			setHandledOpen,
			timeZone,
			now,
			loading,
			failed,
			hasItems: items.length > 0,
			preferencesHideItems:
				!timeline && rankable.length > 0 && ranked.length === 0,
			hasMoreUpdates: updateCount > postLimit,
			showMoreUpdates,
			more,
			searching,
			historyAtStart,
			sparseHistory: more && !historyFailed && sparseScope === searchScope,
			loadEarlier: () => {
				if (!more || searching) return;
				if (postsPerPage !== undefined) showMoreUpdates();
				setSparseScope(undefined);
				setSearch({
					scope: searchScope,
					firstRequest: request + 1,
					existingIds: new Set(chronological.map(({ id }) => id)),
				});
				setRequest(request + 1);
			},
			projectLabel,
			row: {
				busy,
				onReact: react,
				onWork: work,
				signal,
				session,
				events,
				enabled: !loading,
				ignoredAfterMs: model.data?.config.ignoredAfterMs ?? 5000,
			},
		},
	};
}
