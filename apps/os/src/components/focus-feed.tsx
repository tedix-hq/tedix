import { FocusRow } from "./focus-feed-row";
import { useFocusFeedShortcuts } from "./use-focus-feed-shortcuts";
import { useCardSourceFilter } from "./use-card-source-filter";
import { OS_COPY } from "@/shared/os-copy";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkReadNotice } from "@/components/work-read-region";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	Fragment,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useTransition,
} from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import type { ActivityFeedNavigation } from "./activity-feed-app";
import {
	ActivityFeedSources,
	type FeedSourceState,
} from "./activity-feed-sources";
import { ActivityFeedFactorySource } from "./activity-feed-factory-source";
import { TodayPost } from "./today-post";
import {
	DecisionContextSection,
	DecisionContextToolbar,
} from "./decision-context-rail";
import { Button } from "./kumo/button";
import {
	Collection,
	PageSection,
	SectionHeader,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
	CollapsibleTrigger,
} from "./kumo/collapsible";
import { SegmentedControl } from "./kumo/segmented-control";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import { ActivityGroupRow } from "./activity-group-row";
import { StalledCauseRow } from "./stalled-cause-row";
import {
	ACTIVITY_WHO,
	activityDays,
	collapseActivity,
	matchesActivityWho,
	stalledCauses,
	type ActivityWho,
} from "@/lib/feed-timeline";
import { osLocale } from "@/lib/format";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import {
	approvalFeedItems,
	correctionFeedItems,
	decisionFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import {
	EMPTY_FEED_PREFERENCES,
	feedLearningInput,
} from "@tedix/api-contract/utils/activity-feed";
import {
	everythingFeed,
	FOCUS_HISTORY_SURFACES,
	focusDay,
	focusSelection,
	focusSignalInput,
	rankFocusFeed,
	type FocusItem,
	type FocusSignal,
} from "@tedix/api-contract/utils/focus-feed";
import { useDecisionInbox } from "@/lib/use-decision-inbox";
import { useVisibleCardSources } from "@/lib/use-visible-card-sources";
import { CardSourceFilter } from "@/components/card-source-filter";
import { cardSourceOptions, matchesCardSource } from "@/lib/card-source-filter";
import { useTediNames } from "@/lib/use-tedi-names";
import {
	feedStoryActor,
	timelineItems,
} from "@tedix/api-contract/utils/feed-story";
import { buildActivityFeedTools } from "./activity-feed-webmcp-tools";
import { useAppWebMcpTools } from "@/lib/webmcp/use-app-webmcp-tools";
import { ActivityRunningNow } from "./activity-running-now";

export function FocusFeed({
	config,
	postsPerPage,
	navigation,
}: {
	config: ActivityFeedConfig;
	postsPerPage?: number;
	navigation?: ActivityFeedNavigation;
}) {
	const cache = useQueryClient();
	const names = useTediNames();
	const [who, setWho] = useState<ActivityWho>("all");
	const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const filter = navigation?.filter ?? "all";
	const filtered = filter !== "all";
	// "All" is the ranked, budgeted view; any narrower choice is the full timeline.
	const timeline = filtered || who !== "all" || !!navigation?.day;
	const filterLabel =
		filter === "history"
			? OS_COPY.feed.timeline.finished
			: filter === "stalled"
				? OS_COPY.feed.timeline.stalled
				: OS_COPY.feed.filters[filter];
	const emptyMessage =
		filter === "history"
			? OS_COPY.feed.timeline.noFinished
			: filter === "stalled"
				? OS_COPY.feed.timeline.noStalled
				: OS_COPY.feed.timeline.noMatch;
	const [sources, setSources] = useState<Record<string, FeedSourceState>>({});
	const [cardSource, setCardSource] = useCardSourceFilter();
	const [request, setRequest] = useState(0);
	const [now, setNow] = useState(() => new Date());
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const [handledOpen, setHandledOpen] = useState(false);
	const [heldOpen, setHeldOpen] = useState(false);
	// Revealing a long list renders in the background so the toggle stays responsive.
	const [revealing, reveal] = useTransition();
	const [localEvents, setLocalEvents] = useState<LearningInteractionEvent[]>(
		[],
	);
	const [session] = useState(() => ({
		id: crypto.randomUUID(),
		openedAt: Date.now(),
	}));
	const model = useQuery({
		...osQuery.learningFeedback.model.queryOptions({ input: {} }),
		...workRefreshOptions,
	});
	const preferences = useQuery({
		...userPreferencesQueryOptions(),
		...workRefreshOptions,
	});
	const overview = navigation?.showRunningNow === false && !timeline;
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
			projectId: navigation?.projectId,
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
		(p) => !navigation?.projectId || p.id === navigation.projectId,
	);
	const sourceIds = [
		...(config.today ? ["today-receipts"] : []),
		...(config.scope === "organization"
			? [navigation?.projectId ?? "organization"]
			: []),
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
	const sourceFilter = (
		<CardSourceFilter
			value={cardSource}
			onValueChange={setCardSource}
			options={cardSourceOptions(
				factories.sources.map((f) => f.source),
				factories.workspaceName,
			)}
		/>
	);
	const all = everythingFeed(
		items.filter(
			(i) => !navigation?.projectId || i.projectId === navigation.projectId,
		),
		config,
	);
	const timeZone =
		config.today?.timeZone ?? model.data?.config.timezone ?? "UTC";
	const chronological = all.filter((item) => {
		if (navigation?.day && focusDay(item.at, timeZone) !== navigation.day)
			return false;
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
	const root = useRef<HTMLDivElement>(null);
	const counters = useRef(new Set<string>());
	async function saveFeed(change: (p: typeof prefs) => typeof prefs) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const fresh = await osApi.userSettings.getPreferences({});
			try {
				const saved = await osApi.userSettings.updatePreferences({
					expectedRevision: fresh.revision,
					preferences: {
						...fresh.preferences,
						activityFeed: change(
							fresh.preferences.activityFeed ?? EMPTY_FEED_PREFERENCES,
						),
					},
				});
				cache.setQueryData(userPreferencesQueryOptions().queryKey, saved);
				return saved.preferences.activityFeed!;
			} catch (error) {
				if (
					attempt === 2 ||
					!(
						error &&
						typeof error === "object" &&
						"code" in error &&
						error.code === "CONFLICT"
					)
				)
					throw error;
			}
		}
		throw new Error("Feed preferences changed");
	}
	const budgetSignature = selection.selected.map((i) => i.id).join("|");
	useEffect(() => {
		if (overview || loading || failed || budgetReady || timeline) return;
		let active = true;
		void saveFeed((p) => {
			const chosen = focusSelection(
				ranked,
				events,
				now,
				model.data,
				!!config.today,
				p,
			);
			return {
				...p,
				budgetDay: chosen.day,
				shownIds: [
					...new Set([
						...(p.budgetDay === chosen.day ? (p.shownIds ?? []) : []),
						...chosen.selected
							.filter((i) => i.importance !== "critical")
							.map((i) => i.id),
					]),
				],
			};
		}).catch(() => {
			if (active) setStatus(OS_COPY.feed.timeline.preferencesFailed);
		});
		return () => {
			active = false;
		};
	}, [
		overview,
		loading,
		failed,
		budgetReady,
		budgetSignature,
		timeline,
		selection.day,
	]);
	const signal = useCallback(
		async (
			item: ActivityFeedItem,
			reaction: FocusSignal,
			extra: Record<string, string | number | boolean | null> = {},
			/** Recorded by the page, not chosen by the person: never claim a choice failed. */
			observed = false,
		) => {
			const impressionKey = `impression:${item.id}`;
			if (reaction === "impression" && counters.current.has(impressionKey))
				return true;
			if (reaction === "impression") counters.current.add(impressionKey);
			try {
				if (["pin", "hide", "not_important"].includes(reaction))
					await saveFeed((p) => ({
						...p,
						mutedClasses:
							reaction === "pin"
								? p.mutedClasses.filter((id) => id !== item.classId)
								: p.mutedClasses,
						hiddenIds: [
							...new Set(
								reaction === "pin"
									? (p.hiddenIds ?? []).filter((id) => id !== item.id)
									: [...(p.hiddenIds ?? []), item.id],
							),
						],
						pinnedIds: [
							...new Set(
								reaction === "pin"
									? [...(p.pinnedIds ?? []), item.id]
									: (p.pinnedIds ?? []).filter((id) => id !== item.id),
							),
						],
					}));
				const result = await osApi.learningFeedback.recordInteraction(
					focusSignalInput(item, reaction, {
						sessionId: session.id,
						openedAt: session.openedAt,
						feedView: timeline ? "everything" : "for_you",
						...(filtered ? { feedFilter: filter } : {}),
						...extra,
					}),
				);
				if (result.event) setLocalEvents((old) => [...old, result.event!]);
				if (
					["pin", "hide", "not_important", "tell_me_earlier"].includes(reaction)
				) {
					setStatus(OS_COPY.feed.timeline.saved);
					void cache.invalidateQueries({
						queryKey: osQuery.learningFeedback.model.key(),
					});
				}
				return true;
			} catch {
				if (reaction === "impression") counters.current.delete(impressionKey);
				if (!observed) setStatus(OS_COPY.feed.timeline.saveFailed);
				return false;
			}
		},
		[session, cache, timeline, filtered, filter],
	);
	const candidates = held.map((i) => ({
		id: i.id,
		score: i.score,
		factors: i.factors,
		source: i.source,
		at: i.at,
		actor: i.actor,
		projectId: i.projectId,
		classId: i.classId,
		sentence: i.sentence,
		needsAction: i.needsAction,
		attachment: i.attachment ?? null,
		because: i.because ?? null,
		reason: i.done ? "batched" : "ranked_lower",
	}));
	const counterfactual = JSON.stringify(candidates);
	const inventory = JSON.stringify({
		selected: [...selectedIds],
		held: held.map((i) => i.id),
		policy: model.data?.config.focusFeed,
	});
	useEffect(() => {
		if (
			overview ||
			timeline ||
			loading ||
			failed ||
			!budgetReady ||
			!held.length
		)
			return;
		const key = `held:${inventory}`;
		if (counters.current.has(key)) return;
		counters.current.add(key);

		void Promise.all(
			Array.from({ length: Math.ceil(candidates.length / 25) }, (_, batch) =>
				osApi.learningFeedback.recordInteraction({
					clientEventId: crypto.randomUUID(),
					scope: { kind: "personal" },
					surface: "focus_feed_counterfactual",
					eventKind: "delivered",
					targetType: "feed_ranking",
					targetId: session.id,
					metadata: {
						sessionId: session.id,
						policyVersion: 1,
						modelAsOf: model.data?.asOf ?? null,
						policy: model.data?.config.focusFeed ?? null,
						selected: [...selectedIds],
						batch,
						candidates: candidates.slice(batch * 25, (batch + 1) * 25),
						candidateCount: candidates.length,
						candidateSetComplete: !more,
						evidenceSource: "browser_report",
					},
				}),
			),
		).catch(() => {
			counters.current.delete(key);
		});
	}, [
		overview,
		timeline,
		loading,
		failed,
		counterfactual,
		inventory,
		session,
		model.data,
		more,
	]);
	async function react(
		item: ActivityFeedItem,
		reaction: "more" | "mute" | "comment" | "why" | "ignore" | "ask",
		text = "",
	) {
		if (reaction === "ask") {
			if (!item.workItemId || !item.autonomyFeedback) return false;
			try {
				await osApi.workItems.recordDelegationAutonomyFeedback({
					id: item.workItemId,
					eventId: item.autonomyFeedback.eventId,
				});
				setStatus(OS_COPY.feed.timeline.lessonSaved);
				return true;
			} catch {
				setStatus(OS_COPY.feed.timeline.correctionFailed);
				return false;
			}
		}
		if (reaction !== "comment")
			return signal(
				item,
				reaction === "more"
					? "pin"
					: reaction === "mute"
						? "not_important"
						: reaction === "why"
							? "expand_receipt"
							: "ignored_twice",
			);
		try {
			await osApi.learningFeedback.recordInteraction(
				feedLearningInput(item, reaction, text, crypto.randomUUID()),
			);
			setStatus(OS_COPY.feed.timeline.correctionSaved);
			return true;
		} catch {
			setStatus(OS_COPY.feed.timeline.correctionFailed);
			return false;
		}
	}
	async function work(item: ActivityFeedItem) {
		if (!item.projectId) return;
		setBusy(true);
		try {
			await osApi.workItems.create({
				title: item.sentence.slice(0, 500),
				description: `${item.sentence}\n\nSource: ${item.source}`,
				projectId: item.projectId,
				workKind: "other",
			});
			setStatus(OS_COPY.feed.timeline.workCreated);
			void cache.invalidateQueries({ queryKey: osQuery.workItems.key() });
		} catch {
			setStatus(OS_COPY.feed.timeline.workFailed);
		} finally {
			setBusy(false);
		}
	}
	useAppWebMcpTools(
		"activity_feed",
		{ items: visible, busy, react },
		buildActivityFeedTools,
		[],
	);
	useFocusFeedShortcuts(root);
	const render = (item: FocusItem, budgeted = false) => (
		<FocusRow
			key={item.id}
			item={item}
			actor={feedStoryActor(item, names)}
			project={projectLabel(item.projectId)}
			busy={busy}
			onReact={react}
			onWork={work}
			signal={signal}
			budgeted={budgeted && item.importance !== "critical"}
			session={session}
			events={events}
			enabled={!loading}
			ignoredAfterMs={model.data?.config.ignoredAfterMs ?? 5000}
		/>
	);
	const toggleGroup = (key: string) =>
		setOpenGroups((open) => {
			const next = new Set(open);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	// Stalled work reads by cause: a repeat is one row with a count, not a list.
	const causes = (list: FocusItem[]) => (
		<Collection role="list" aria-label={OS_COPY.feed.timeline.stalledList}>
			{stalledCauses(list).map((group) =>
				// A stall that happened once is its own record already.
				group.items.length === 1 ? (
					render(group.items[0]!)
				) : (
					<Fragment key={group.key}>
						<StalledCauseRow
							group={group}
							actor={feedStoryActor(group.items[0]!, names)}
							project={projectLabel(group.items[0]!.projectId)}
							open={openGroups.has(group.key)}
							onToggle={() => toggleGroup(group.key)}
						/>
						{openGroups.has(group.key) && group.items.map((i) => render(i))}
					</Fragment>
				),
			)}
		</Collection>
	);
	const days = (list: FocusItem[], budgeted = false) =>
		activityDays(list, timeZone, now, osLocale()).map((day) => (
			<PageSection key={day.day} aria-label={day.label} className="ft-day">
				<h3 className="ft-day-label">{day.label}</h3>
				<Collection role="list">
					{collapseActivity(day.items).map((entry) =>
						entry.kind === "item" ? (
							render(entry.item, budgeted)
						) : (
							<Fragment key={entry.key}>
								<ActivityGroupRow
									id={entry.key}
									items={entry.items}
									actor={feedStoryActor(entry.items[0]!, names)}
									by={entry.by}
									open={openGroups.has(entry.key)}
									onToggle={() => toggleGroup(entry.key)}
								/>
								{openGroups.has(entry.key) &&
									entry.items.map((i) => render(i, budgeted))}
							</Fragment>
						),
					)}
				</Collection>
			</PageSection>
		));
	const chips = (
		<div className="ft-chips flex min-w-0 flex-wrap items-center gap-1">
			<SegmentedControl
				ariaLabel={OS_COPY.feed.timeline.whoGroup}
				value={who}
				onValueChange={setWho}
				options={ACTIVITY_WHO.map((value) => ({
					value,
					label: OS_COPY.feed.timeline.who[value],
				}))}
			/>
			{sourceFilter}
		</div>
	);
	const today = config.today && (
		<div hidden={timeline}>
			<TodayPost
				config={config.today}
				onUpdate={onUpdate}
				compact
				changesSinceLook={
					new Map(
						events
							.filter(
								(e) =>
									e.metadata?.reaction === "open" &&
									typeof e.metadata?.projectId === "string",
							)
							.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
							.map((e) => {
								const projectId = String(e.metadata?.projectId);
								const latest = all.find(
									(i) =>
										i.projectId === projectId && i.at > e.occurredAt && i.done,
								);
								return [
									projectId,
									latest
										? OS_COPY.feed.timeline.sinceLooked(latest.sentence)
										: OS_COPY.feed.timeline.nothingSinceLooked,
								];
							}),
					)
				}
			/>
		</div>
	);
	return (
		<div
			ref={root}
			tabIndex={0}
			role="region"
			aria-label={OS_COPY.feed.timeline.region}
			aria-keyshortcuts="J K"
			className="feed-deck fd-feed focus-feed mx-auto w-full min-w-0 max-w-3xl pb-8"
			data-workspace-app-entry="activity-feed"
		>
			{config.scope === "organization" && (
				<ActivityFeedSources
					projectId={navigation?.projectId}
					pageSize={config.pageSize}
					request={request}
					onUpdate={onUpdate}
				/>
			)}
			{projects.map((p) => (
				<ActivityFeedSources
					key={p.id}
					projectId={p.id}
					pageSize={config.pageSize}
					request={request}
					onUpdate={onUpdate}
				/>
			))}
			{factories.sources.map((f) => (
				<ActivityFeedFactorySource
					key={`${f.source.workspaceId}-${f.source.label}`}
					sourceKey={`factory-${f.source.workspaceId}-${f.source.label}`}
					binding={f}
					onUpdate={onUpdate}
				/>
			))}
			<DecisionContextToolbar />
			{navigation?.showRunningNow !== false && (
				<ActivityRunningNow config={config} projectId={navigation?.projectId} />
			)}
			{filtered ? (
				<SectionHeader className="items-center">
					<SectionTitle>{filterLabel}</SectionTitle>
					{sourceFilter}
					{navigation?.onFilterChange ? (
						<Button
							variant="ghost"
							onClick={() => {
								setWho("all");
								navigation.onFilterChange?.("all");
							}}
						>
							{OS_COPY.feed.timeline.showAllActivity}
						</Button>
					) : (
						<Link href="/work?tab=in-progress">
							{OS_COPY.feed.timeline.showAllActivity}
						</Link>
					)}
				</SectionHeader>
			) : overview ? (
				<Collapsible>
					<CollapsibleDefaultTrigger>Feed options</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						{chips}
						{today}
					</CollapsibleDefaultContent>
				</Collapsible>
			) : (
				chips
			)}
			{status && <p role="status">{status}</p>}
			<WorkReadNotice
				failed={failed}
				partial={items.length > 0}
				errors={[
					preferences.error ?? preferences.failureReason,
					history.error ?? history.failureReason,
					model.error ?? model.failureReason,
					decisions.inbox.error ?? decisions.inbox.failureReason,
				]}
				retrying={
					preferences.isFetching ||
					history.isFetching ||
					model.isFetching ||
					decisions.inbox.isFetching
				}
				retry={() =>
					cache.refetchQueries({
						type: "active",
						predicate: (query) => query.state.status === "error",
					})
				}
			/>
			{!overview && today}
			<div
				id="feed-receipts"
				role="feed"
				aria-label={
					filtered
						? filterLabel
						: timeline
							? OS_COPY.feed.timeline.whoRegion(OS_COPY.feed.timeline.who[who])
							: OS_COPY.feed.timeline.forYou
				}
				aria-busy={loading || revealing}
			>
				{overview ? (
					<>
						{visible.length > 0 && (
							<Collection
								appearance="inline"
								role="list"
								className="activity-post-list divide-y-0"
							>
								{visible.map((item) => render(item))}
							</Collection>
						)}
						{!loading && !failed && !visible.length && (
							<Text>No updates yet.</Text>
						)}
					</>
				) : filter === "stalled" ? (
					visible.length > 0 && causes(visible)
				) : timeline ? (
					days(visible)
				) : (
					<>
						{days([...needs, ...visibleUpdates], true)}
						{!needs.length && !updates.length && !loading && (
							<Text tone="secondary">{OS_COPY.feed.timeline.nothingNew}</Text>
						)}
						{waiting.length > 0 && (
							<Collapsible
								open={heldOpen}
								onOpenChange={(open) => reveal(() => setHeldOpen(open))}
							>
								<CollapsibleTrigger className="w-full justify-start">
									{heldOpen
										? OS_COPY.feed.timeline.lowerPriorityHide
										: OS_COPY.feed.timeline.lowerPriority(waiting.length)}
								</CollapsibleTrigger>
								<CollapsibleContent>{days(waiting)}</CollapsibleContent>
							</Collapsible>
						)}
						{handled.length > 0 && (
							<Collapsible
								render={<section />}
								className="focus-handled"
								open={handledOpen}
								onOpenChange={(open) => reveal(() => setHandledOpen(open))}
							>
								<CollapsibleTrigger className="w-full justify-start">
									{OS_COPY.feed.timeline.handled(handled.length)}
								</CollapsibleTrigger>
								<CollapsibleContent>{days(handled)}</CollapsibleContent>
							</Collapsible>
						)}
					</>
				)}
				{updateCount > postLimit && (
					<Button variant="ghost" onClick={() => setPages((n) => n + 1)}>
						More updates
					</Button>
				)}
			</div>
			{loading && !failed && !items.length && (
				<div role="status" aria-label={OS_COPY.feed.timeline.opening}>
					<ListSkeleton />
				</div>
			)}
			{!loading && !failed && !visible.length && timeline && (
				<div role="status">
					<Text>{filtered ? emptyMessage : OS_COPY.feed.timeline.empty}</Text>
				</div>
			)}
			{more && (
				<Button
					variant="ghost"
					className="focus-more"
					onClick={() => {
						if (postsPerPage !== undefined) setPages((n) => n + 1);
						setRequest((r) => r + 1);
					}}
					disabled={loading}
				>
					{OS_COPY.feed.timeline.earlier}
				</Button>
			)}
			<DecisionContextSection title={OS_COPY.feed.timeline.preferences}>
				<Text>{OS_COPY.feed.timeline.hint}</Text>
				{navigation?.apps}
			</DecisionContextSection>
		</div>
	);
}
