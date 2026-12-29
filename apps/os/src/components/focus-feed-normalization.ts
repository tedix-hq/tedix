import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import type { FeedPreferences } from "@tedix/api-contract/utils/activity-feed";
import {
	approvalFeedItems,
	correctionFeedItems,
	decisionFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import { timelineItems } from "@tedix/api-contract/utils/feed-story";
import {
	everythingFeed,
	focusDay,
	type FocusItem,
	type focusSelection,
} from "@tedix/api-contract/utils/focus-feed";
import { matchesCardSource, type CardOrigin } from "@/lib/card-source-filter";
import {
	matchesActivityWho,
	stalledCauses,
	type ActivityWho,
} from "@/lib/feed-timeline";
import { OS_COPY } from "@/shared/os-copy";
import type { FeedSourceState } from "./activity-feed-sources";
import type { ActivityFeedFilter } from "./focus-feed-filters";

export function normalizeWorkFeedItems(
	events: LearningInteractionEvent[],
	requests: Parameters<typeof decisionFeedItems>[0],
	workApprovals: Parameters<typeof approvalFeedItems>[0],
	runtimeApprovals: readonly ApprovalRequest[],
	now: Date,
): ActivityFeedItem[] {
	return [
		...correctionFeedItems(events, OS_COPY.feed),
		...decisionFeedItems(requests, now),
		...approvalFeedItems(workApprovals, now).map((item) => ({
			...item,
			id: item.id.replace(/^approval:/, "work-approval:"),
		})),
		...runtimeApprovals.map((approval): ActivityFeedItem => ({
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
		})),
	];
}

export function normalizeFocusFeedItems({
	sources,
	sourceIds,
	factoryOrigins,
	cardSource,
	workItems,
	projectId,
	config,
}: {
	sources: Readonly<Record<string, FeedSourceState>>;
	sourceIds: readonly string[];
	factoryOrigins: ReadonlyMap<string, CardOrigin>;
	cardSource: string;
	workItems: readonly ActivityFeedItem[];
	projectId?: string;
	config: ActivityFeedConfig;
}) {
	const items = [
		...Object.entries(sources)
			.filter(
				([id]) =>
					sourceIds.includes(id) &&
					matchesCardSource(cardSource, factoryOrigins.get(id) ?? null),
			)
			.flatMap(([, source]) => source.items),
		...(matchesCardSource(cardSource, null) ? workItems : []),
	];
	const all = everythingFeed(
		items.filter((i) => !projectId || i.projectId === projectId),
		config,
	);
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
	return { items, all, rankable };
}

export function filterChronologicalFeed(
	all: readonly ActivityFeedItem[],
	filter: ActivityFeedFilter,
	who: ActivityWho,
	/** Keeps one actor's rows; undefined keeps everyone's. */
	byActor: ((item: ActivityFeedItem) => boolean) | undefined,
	day: string | undefined,
	timeZone: string,
) {
	return all.filter((item) => {
		if (day && focusDay(item.at, timeZone) !== day) return false;
		if (!matchesActivityWho(item, who) || byActor?.(item) === false)
			return false;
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
}

function overviewPosts(
	ranked: readonly FocusItem[],
	outcomes: ReadonlySet<string>,
) {
	// Keep a varied set of work in view. Related events stay on the task.
	const seenWork = new Set<string>();
	const isPost = (item: FocusItem) =>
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
	return posts;
}

const PROBLEM_DAYS = 7;
const PROBLEM_LIMIT = 5;

/**
 * This week's work that ended badly or stopped and has not finished since.
 * It always shows, one row per cause: a failure is not a low-priority update.
 */
function recentProblems(ranked: readonly FocusItem[], now: Date) {
	const since = new Date(now.getTime() - PROBLEM_DAYS * 86_400_000);
	const recovered = (item: FocusItem) =>
		item.workItemId !== null &&
		ranked.some(
			(later) =>
				later.done &&
				later.workItemId === item.workItemId &&
				later.at > item.at,
		);
	return stalledCauses(
		ranked.filter(
			(item) =>
				item.stalled &&
				!item.needsAction &&
				item.resultOutcome !== "cancelled" &&
				Date.parse(item.at) >= since.getTime() &&
				!recovered(item),
		),
	)
		.slice(0, PROBLEM_LIMIT)
		.flatMap((cause) => cause.items);
}

export function groupFocusFeed(
	ranked: readonly FocusItem[],
	selection: ReturnType<typeof focusSelection>,
	prefs: FeedPreferences,
	now: Date,
) {
	const problems = recentProblems(ranked, now);
	const problemIds = new Set(problems.map((i) => i.id));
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
		(i) =>
			(i.importance === "critical" || budgetReady) &&
			outcomes.has(i.id) &&
			!problemIds.has(i.id),
	);
	const selectedIds = new Set([...needs, ...updates].map((i) => i.id));
	const held = ranked.filter((i) => !selectedIds.has(i.id));
	const handled = held.filter((i) => i.done);
	const waiting = held.filter((i) => !i.done && !problemIds.has(i.id));
	const posts = overviewPosts(ranked, outcomes);
	return {
		budgetReady,
		problems,
		needs,
		updates,
		selectedIds,
		held,
		handled,
		waiting,
		posts,
	};
}

export function projectChangesSinceLook(
	events: readonly LearningInteractionEvent[],
	all: readonly ActivityFeedItem[],
) {
	return new Map(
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
	);
}
