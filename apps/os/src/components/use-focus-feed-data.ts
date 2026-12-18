import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import {
	approvalFeedItems,
	correctionFeedItems,
	decisionFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import { EMPTY_FEED_PREFERENCES } from "@tedix/api-contract/utils/activity-feed";
import { timelineItems } from "@tedix/api-contract/utils/feed-story";
import {
	everythingFeed,
	FOCUS_HISTORY_SURFACES,
	focusDay,
	focusSelection,
	rankFocusFeed,
} from "@tedix/api-contract/utils/focus-feed";
import { matchesCardSource } from "@/lib/card-source-filter";
import { matchesActivityWho, type ActivityWho } from "@/lib/feed-timeline";
import { osQuery } from "@/lib/os-query-options";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
import { useDecisionInbox } from "@/lib/use-decision-inbox";
import { useVisibleCardSources } from "@/lib/use-visible-card-sources";
import { workRefreshOptions } from "@/lib/work-refresh";
import { OS_COPY } from "@/shared/os-copy";
import type { FeedSourceState } from "./activity-feed-sources";
import type { ActivityFeedFilter } from "./focus-feed-filters";
import { useFocusFeedFeedback } from "./use-focus-feed-feedback";

export function useFocusFeedData({
	config,
	postsPerPage,
	projectId,
	day,
	filter,
	who,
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
	cardSource: string;
	overview: boolean;
	timeline: boolean;
}) {
	const cache = useQueryClient();
	const [sources, setSources] = useState<Record<string, FeedSourceState>>({});
	const [request, setRequest] = useState(0);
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
		(p) => !projectId || p.id === projectId,
	);
	const sourceIds = [
		...(config.today ? ["today-receipts"] : []),
		...(config.scope === "organization" ? [projectId ?? "organization"] : []),
		...projects.map((p) => p.id),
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
	const workItems: ActivityFeedItem[] = [
		...correctionFeedItems(events, OS_COPY.feed),
		...decisionFeedItems(decisions.requests, now),
		...approvalFeedItems(decisions.work, now).map((item) => ({
			...item,
			id: item.id.replace(/^approval:/, "work-approval:"),
		})),
		...(decisions.approvals?.data?.data ?? []).map(
			(approval): ActivityFeedItem => ({
				id: `approval:${approval.id}`,
				actor: "Tedix",
				sentence: approval.review.operatorQuestion || approval.description,
				source: `/work?tab=needs-you&type=decisions#card=approval:${approval.id}`,
				projectId: null,
				workItemId: null,
				tediId: approval.tediId,
				kind: "approval",
				classId: `approval:${approval.actionType}`.slice(0, 100),
				importance: "high",
				at: approval.createdAt,
				dueAt: approval.expiresAt,
				needsAction: true,
				stalled: false,
				done: false,
				explanation: approval.description,
				reactions: [],
			}),
		),
	];
	const items: ActivityFeedItem[] = [
		...Object.entries(sources)
			.filter(
				([id]) =>
					sourceIds.includes(id) &&
					matchesCardSource(cardSource, factoryOrigins.get(id) ?? null),
			)
			.flatMap(([, s]) => s.items),
		...(matchesCardSource(cardSource, null) ? workItems : []),
	];
	const all = everythingFeed(
		items.filter((i) => !projectId || i.projectId === projectId),
		config,
	);
	const timeZone =
		config.today?.timeZone ?? model.data?.config.timezone ?? "UTC";
	const chronological = all.filter((item) => {
		if (day && focusDay(item.at, timeZone) !== day) return false;
		if (!matchesActivityWho(item, who)) return false;
		switch (filter) {
			case "history":
				return item.done;
			case "stalled":
				return item.stalled;
			case "attention":
				return item.needsAction && !item.done;
			case "office":
				return item.kind === "decision" || item.kind === "correction";
			case "queue":
				return !item.done && !item.stalled && !item.needsAction;
			default:
				return true;
		}
	});
	const rankable = all.filter(
		(item) =>
			item.kind !== "work" ||
			item.classId !== "work:work.completed" ||
			!item.done ||
			!all.some(
				(receipt) =>
					receipt.kind === "result" &&
					receipt.done &&
					receipt.workItemId === item.workItemId,
			),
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
	const budgetReady = selection.selected.every(
		(i) =>
			i.importance === "critical" ||
			(prefs.budgetDay === selection.day && prefs.shownIds?.includes(i.id)),
	);
	// A repeated status message isn't a second outcome. Everything keeps every canonical record.
	const outcomes = new Set(timelineItems(ranked).map((i) => i.id));
	const needs = selection.needs.filter(
		(i) => i.importance === "critical" || budgetReady,
	);
	const updates = selection.updates.filter(
		(i) => (i.importance === "critical" || budgetReady) && outcomes.has(i.id),
	);
	const selectedIds = new Set([...needs, ...updates].map((i) => i.id));
	const held = ranked.filter((i) => !selectedIds.has(i.id));
	const handled = held.filter((i) => i.done);
	const waiting = held.filter((i) => !i.done);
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
	const more = states.some((s) => s?.more) || decisions.more;
	// Keep a varied set of work in view. Related events stay on the task.
	const seenWork = new Set<string>();
	const isPost = (item: (typeof ranked)[number]) =>
		item.kind === "result" ||
		item.kind === "signal" ||
		item.classId === "work:comment" ||
		Boolean(item.attachment);
	const posts = [
		...ranked.filter(isPost),
		...ranked.filter((item) => !isPost(item)),
	].filter((item) => {
		if (item.classId === "work:reply" || !outcomes.has(item.id)) return false;
		const key = item.workItemId ?? item.id;
		if (seenWork.has(key)) return false;
		seenWork.add(key);
		return true;
	});
	const question = ranked.find(
		(item) =>
			item.kind === "decision" &&
			item.classId === "question" &&
			item.needsAction &&
			(!item.workItemId || !seenWork.has(item.workItemId)),
	);
	if (question) posts.splice(Math.min(posts.length, 2), 0, question);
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
		queries: Array.from(projectIds, projectDetailQueryOptions),
		combine: (results) =>
			results.flatMap(({ data }) =>
				data ? [[data.id, data.name] as const] : [],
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
		more,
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
		? new Map(
				events
					.filter(
						(event) =>
							event.metadata?.reaction === "open" &&
							typeof event.metadata?.projectId === "string",
					)
					.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
					.map((event) => {
						const projectId = String(event.metadata?.projectId);
						const latest = all.find(
							(item) =>
								item.projectId === projectId &&
								item.at > event.occurredAt &&
								item.done,
						);
						return [
							projectId,
							latest
								? OS_COPY.feed.timeline.sinceLooked(latest.sentence)
								: OS_COPY.feed.timeline.nothingSinceLooked,
						] as const;
					}),
			)
		: undefined;

	const showMoreUpdates = () => setPages((page) => page + 1);
	return {
		status,
		request,
		onUpdate,
		projects,
		factories,
		changesSinceLook,
		readNotice: {
			failed,
			partial: items.length > 0,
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
			visible,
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
			hasMoreUpdates: updateCount > postLimit,
			showMoreUpdates,
			more,
			loadEarlier: () => {
				if (postsPerPage !== undefined) showMoreUpdates();
				setRequest((request) => request + 1);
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
