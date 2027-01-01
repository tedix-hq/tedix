import {
	workTitleFilter,
	workGroupScopeFilters,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { isGermanOsLocale } from "@/shared/os-copy-de";
import { WorkMapReadInputSchema } from "@tedix/api-contract/schemas/work-map";
import { CONNECTION_ACCESS_REQUEST_SUBJECT } from "@tedix/api-contract/schemas/connection-credentials";
import { queryOptions } from "@tanstack/react-query";
import * as z from "zod";
import { osQuery } from "@/lib/os-query-options";
import {
	workItemListQueryOptions,
	WORK_INTERACTIONS_LIMIT,
	WORK_CAPACITY_LIMIT,
} from "@/lib/query-options/work";

export const recentlyFinishedQueryOptions = ({
	project,
	group,
	q,
}: Pick<WorkHomeSearch, "project" | "group" | "q">) =>
	workItemListQueryOptions({
		projectId: project,
		...workGroupScopeFilters(group),
		titleContains: workTitleFilter(q),
		disposition: "completed",
		sortBy: "completion",
		limit: 3,
	});

export type WorkInteractionListView = "inbox" | "outbox" | "audit";

export const workInteractionsQueryOptions = (
	cursor?: { at: string; id: string },
	view: WorkInteractionListView = "inbox",
	states?: Array<"open" | "resolved" | "cancelled" | "expired">,
) => {
	const input = {
		limit: WORK_INTERACTIONS_LIMIT,
		...(cursor ? { cursor } : {}),
		...(states ? { states } : {}),
	};
	if (view === "outbox")
		return osQuery.workInteractions.listOutbox.queryOptions({ input });
	if (view === "audit")
		return osQuery.workInteractions.listAudit.queryOptions({ input });
	return osQuery.workInteractions.listInbox.queryOptions({ input });
};

/**
 * One full page, so most people get every open request from a single read. The
 * count waits for all of them, and a longer inbox continues from the cursor.
 */
export const firstDecisionPageOptions = (projectId?: string, limit = 50) =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { projectId, limit, states: ["open"] },
	});

export const decisionWorkApprovalsOptions = (projectId?: string, limit = 50) =>
	osQuery.workApprovals.listInbox.queryOptions({
		input: { projectId, limit, statuses: ["pending"] },
	});

/** The open requests addressed to the caller: the Needs you list and its count. */
export const workNeedsYouInteractionsQueryOptions = () =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { limit: 100, states: ["open"] },
		meta: LIVE_QUERY_META,
	});

export const recentWorkWithdrawalsQueryOptions = () =>
	osQuery.workInteractions.listOutbox.infiniteOptions({
		input: (cursor: { at: string; id: string } | undefined) => ({
			limit: WORK_INTERACTIONS_LIMIT,
			states: ["expired"],
			recentWithdrawals: true,
			cursor,
		}),
		initialPageParam: undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		meta: LIVE_QUERY_META,
	});

export const connectionAccessInboxQueryOptions = () =>
	osQuery.workInteractions.listInbox.infiniteOptions({
		input: (cursor: { at: string; id: string } | undefined) => ({
			limit: 50,
			states: ["open"],
			kinds: ["handoff"],
			subjectSearch: CONNECTION_ACCESS_REQUEST_SUBJECT,
			cursor,
		}),
		initialPageParam: undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		meta: LIVE_QUERY_META,
		staleTime: 0,
	});

const inboxUrgencyMetadata = z.object({
	notification: z
		.object({ state: z.string().optional() })
		.nullish()
		.catch(null),
	attention: z.object({ kind: z.string().optional() }).nullish().catch(null),
	triage: z.object({ urgency: z.string().optional() }).nullish().catch(null),
});

/** Match the server's urgency precedence without a second inbox request. */
export const workUrgentInteractionsQueryOptions = () =>
	queryOptions({
		...workNeedsYouInteractionsQueryOptions(),
		select: (page) => ({
			...page,
			data: page.data.filter(({ request }) => {
				const metadata = inboxUrgencyMetadata.parse(request.metadata);
				return (
					metadata.notification?.state === "immediate" ||
					(metadata.attention?.kind !== "fyi" &&
						metadata.triage?.urgency === "now")
				);
			}),
		}),
	});

/** Include resolved requests so answers do not disappear from today's totals. */
export const workOfficeKnocksQueryOptions = () =>
	osQuery.workInteractions.listInbox.queryOptions({
		input: { limit: 100 },
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: true,
	});

/** Reply-draft outcomes for the caller's questions since `since` (ISO). */
export const replyDraftAcceptanceQueryOptions = (since: string) =>
	osQuery.agentTurnTriage.getReplyDraftAcceptance.queryOptions({
		input: { since },
		meta: LIVE_QUERY_META,
	});

/** Captured turns, drafts and lesson deliveries for the caller since `since`. */
export const captureHealthQueryOptions = (since: string) =>
	osQuery.agentTurnTriage.getCaptureHealth.queryOptions({
		input: { since },
		meta: LIVE_QUERY_META,
	});

/** The caller's drafting tedis this week and today, ranked by replies that stood. */
export const replyDraftLeaderboardQueryOptions = (
	since: string,
	todaySince: string,
) =>
	osQuery.agentTurnTriage.getReplyDraftLeaderboard.queryOptions({
		input: { since, todaySince },
		meta: LIVE_QUERY_META,
	});

/** The lessons the caller's sessions receive, newest first. */
export const notebookLessonsQueryOptions = () =>
	osQuery.agentTurnTriage.listLessons.queryOptions({
		input: { limit: 50 },
		meta: LIVE_QUERY_META,
	});

/** Delivered vs holdout corrections for the caller's lessons over recent weeks. */
export const lessonEffectivenessQueryOptions = (weeks: number) =>
	osQuery.agentTurnTriage.getLessonEffectiveness.queryOptions({
		input: { weeks },
	});

export const workInteractionDetailQueryOptions = (
	requestId: string,
	responseCursor?: { at: string; id: string },
) =>
	osQuery.workInteractions.get.queryOptions({
		input: {
			requestId,
			responseLimit: WORK_INTERACTIONS_LIMIT,
			...(responseCursor ? { responseCursor } : {}),
		},
	});

export const dispatcherHealthQueryOptions = () =>
	osQuery.dispatcherHealth.list.queryOptions({});

/** Hourly admissions and outcomes one machine reported over the last 12 hours. */
export const runnerThroughputQueryOptions = (machineName: string) =>
	osQuery.dispatcherHealth.listRunnerThroughput.queryOptions({
		input: { machineName, hours: 12 },
	});

/** Recent attempts the Runners view joins to runner reports for titles and outcomes. */
export const workRunnerAttemptsQueryOptions = () =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: { includeLaneState: false, limit: 100 },
	});

/** Every running Attempt, so each hosted agent session gets its own row. */
export const workRunningAttemptsQueryOptions = () =>
	osQuery.workItems.listAttemptProjection.queryOptions({
		input: { includeLaneState: false, runtimeStates: ["running"], limit: 100 },
	});

/** Work stops counting as moving after this many quiet hours. */
export const STALLED_AFTER_HOURS = 12;

export const workMapQueryOptions = (
	stalledAfterHours: number,
	scope: Omit<
		z.output<typeof WorkMapReadInputSchema>,
		"stalledAfterHours" | "language"
	> = {},
) =>
	osQuery.workMap.read.queryOptions({
		input: {
			stalledAfterHours,
			...scope,
			...(isGermanOsLocale() ? { language: "de" as const } : {}),
		},
	});

export function progressMapQueryOptions(search: WorkHomeSearch) {
	const titleContains = workTitleFilter(search.q);
	const filterReasons = search.tab === "in-progress" && search.show === "stuck";
	return workMapQueryOptions(STALLED_AFTER_HOURS, {
		...workGroupScopeFilters(search.group),
		...(titleContains && !filterReasons ? { titleContains } : {}),
		...(search.project ? { projectId: search.project } : {}),
	});
}

type OfficeCursor = { at: string; id: string } | undefined;

/** Pages back through the retained 24 hours with the server's cursor. */
export const officeOperationsQueryOptions = () =>
	osQuery.workAgentSessions.listOperations.infiniteOptions({
		input: (before: OfficeCursor) => ({ limit: 100, before }),
		initialPageParam: undefined as OfficeCursor,
		getNextPageParam: (page) => page.nextBefore ?? undefined,
		retry: false,
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: true,
	});

export const attentionLayoutQueryOptions = () =>
	osQuery.workAgentSessions.getAttentionLayout.queryOptions({ input: {} });

export const workAttentionQueryFilter = () => ({
	queryKey: osQuery.workAgentSessions.attention.key({ type: "query" }),
});

export const workAttentionQueryOptions = (
	workspaceId?: string,
	view?: "activity",
) =>
	osQuery.workAgentSessions.attention.queryOptions({
		input: {
			utcOffsetMinutes: new Date().getTimezoneOffset(),
			workspaceId,
			view,
		},
		staleTime: 0,
	});

export const workAgentSessionsQueryOptions = (
	includeEnded = false,
	discovered?: boolean,
) =>
	osQuery.workAgentSessions.list.queryOptions({
		input: {
			...(includeEnded ? { includeEnded: true } : {}),
			...(discovered === undefined ? {} : { discovered }),
		},
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: true,
	});

/** Sessions the caller started in a local agent app, outside Tedix lanes. */
export const discoveredAgentSessionsQueryOptions = () =>
	workAgentSessionsQueryOptions(true, true);

/** The caller's private request ledger: what they asked their local agents. */
export const agentSessionRequestsQueryOptions = () =>
	osQuery.workAgentSessions.listRequests.queryOptions({
		input: { limit: 200 },
		retry: false,
		retryOnMount: false,
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: true,
	});

export const workProjectContributorsQueryOptions = (projectId: string) =>
	osQuery.workAgentSessions.contributors.queryOptions({
		input: { projectId },
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: true,
	});

export const workSchedulerQueryOptions = () =>
	osQuery.workScheduler.listReady.queryOptions({
		input: { limit: 50, candidateLimit: 200 },
	});

export const workResourcePoolsQueryOptions = (
	cursor?: string,
	resourceKey?: string,
	saturatedOnly = false,
) =>
	osQuery.workItems.listResourcePools.queryOptions({
		input: {
			limit: WORK_CAPACITY_LIMIT,
			...(cursor ? { cursor } : {}),
			...(resourceKey ? { resourceKey } : {}),
			...(saturatedOnly ? { saturatedOnly: true } : {}),
		},
	});

export const workBudgetEnvelopesQueryOptions = (cursor?: string) =>
	osQuery.workItems.listBudgetEnvelopes.queryOptions({
		input: {
			limit: WORK_CAPACITY_LIMIT,
			includeDisabled: true,
			...(cursor ? { cursor } : {}),
		},
	});
