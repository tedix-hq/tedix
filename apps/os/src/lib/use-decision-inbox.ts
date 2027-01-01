import { workRefreshOptions } from "@/lib/work-refresh";
import { cardScheduleDates } from "@tedix/api-contract/utils/card-schedule";
import { useCardSchedule } from "@/lib/use-card-schedule";
import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	decisionWorkApprovalsOptions,
	firstDecisionPageOptions,
} from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import { projectDeckCards } from "@tedix/api-contract/utils/deck-projection";
import type { DeckRoutingReceipt } from "@tedix/api-contract/utils/deck-routing";
import { useFactoryCardCount } from "@/lib/use-factory-card-count";
import { useOmitRefused } from "@/lib/use-omit-refused";
import { useDeckRoutingAudit } from "@/lib/use-deck-routing-audit";
import { subscribeDecisionSourceRefresh } from "@/lib/decision-source-refresh";
import { openCommitmentReminders } from "@/lib/commitment-reminders";

/** At most this many older inbox pages are read per refresh; the rest shows as more. */
const EARLIER_PAGE_CAP = 4;

/** The header and Deck use the same recipient checks, project scope and bounded pages. */
export function useDecisionInbox(
	config?: DecisionDeckConfig,
	destination: "deck" | "all" = "deck",
) {
	const { now, timeZone } = useCardSchedule();
	const client = useQueryClient();
	const omitRefused = useOmitRefused();
	const inboxRead = useQuery({
		...firstDecisionPageOptions(config?.projectId, config?.limit),
		enabled: Boolean(config),
		...workRefreshOptions,
	});
	const inbox = omitRefused(inboxRead);
	// Let the first inbox read start before refreshing its producers.
	const refreshSources =
		Boolean(config) && (inbox.isFetched || inbox.failureCount > 0);
	const learningRead = useQuery({
		...osQuery.learningFeedback.model.queryOptions({ input: {} }),
		enabled: Boolean(config),
		...workRefreshOptions,
	});
	const learning = omitRefused(learningRead);
	useEffect(() => {
		if (refreshSources) return subscribeDecisionSourceRefresh(client);
	}, [refreshSources, client]);

	const factories = useFactoryCardCount(
		config?.factorySources ?? [],
		config?.routing,
		learning.data,
		config?.classPolicies,
	);

	// A scheduled reminder can be older than the newest inbox page.
	const earlierEnabled = Boolean(config && inbox.data?.nextCursor);
	const earlierRead = useInfiniteQuery({
		...osQuery.workInteractions.listInbox.infiniteOptions({
			input: (cursor: { at: string; id: string } | undefined) => ({
				projectId: config?.projectId,
				limit: config?.limit ?? 50,
				states: ["open"],
				cursor,
			}),
			initialPageParam: inbox.data?.nextCursor ?? undefined,
			getNextPageParam: (page) => page.nextCursor ?? undefined,
		}),
		enabled: earlierEnabled,
		...workRefreshOptions,
	});
	const earlier = omitRefused(earlierRead);
	// A refetch re-reads only the pages already loaded, so the cap also bounds
	// every later refresh. The page count reruns the walk when a page lands
	// between renders.
	const earlierPageCount = earlier.data?.pages.length ?? 0;
	const earlierWalking =
		earlier.hasNextPage && earlierPageCount < EARLIER_PAGE_CAP;
	useEffect(() => {
		if (
			earlierEnabled &&
			earlierWalking &&
			!earlier.isFetching &&
			!earlier.isError
		)
			void earlier.fetchNextPage();
	}, [
		earlierEnabled,
		earlierWalking,
		earlierPageCount,
		earlier.isFetching,
		earlier.isError,
		earlier.fetchNextPage,
	]);
	const earlierPending =
		earlierEnabled && (earlier.isPending || earlierWalking);
	const earlierFailed = earlierEnabled && earlier.isError;
	// Prioritize older approvals during pagination, or recover them if the
	// first read fails. A complete inbox page already includes them.
	const approvalRequestsEnabled =
		Boolean(config) && (earlierEnabled || inbox.isError);
	const approvalQuery = useQuery({
		...osQuery.workInteractions.listInbox.queryOptions({
			input: {
				projectId: config?.projectId,
				limit: config?.limit ?? 50,
				states: ["open"],
				decisionKind: "approval",
			},
		}),
		enabled: approvalRequestsEnabled,
		...workRefreshOptions,
	});
	const approvalRequests = approvalRequestsEnabled
		? omitRefused(approvalQuery)
		: undefined;
	const approvalsRead = useQuery({
		...pendingApprovalsQueryOptions(),
		enabled: Boolean(config) && !config?.projectId,
		...workRefreshOptions,
	});
	const approvals = omitRefused(approvalsRead);
	const workApprovalsRead = useQuery({
		...decisionWorkApprovalsOptions(config?.projectId, config?.limit),
		enabled: Boolean(config),
		...workRefreshOptions,
	});
	const workApprovals = omitRefused(workApprovalsRead);
	// The queue is projected again only when one of its reads changes, not on
	// every render of the screens that share it.
	const runtimeApprovals = config?.projectId ? undefined : approvals.data?.data;
	// Callers parse their config on each render, so routing is compared by value.
	const routingKey = JSON.stringify(config?.routing ?? null);
	const routing =
		useMemo(
			() => JSON.parse(routingKey) as DecisionDeckConfig["routing"] | null,
			[routingKey],
		) ?? undefined;
	const enabled = Boolean(config);
	const queue = useMemo(() => {
		// Disabled queries can still return cached rows. When a badge reuses
		// the shared inbox, only the provider should project and audit them.
		if (!enabled)
			return {
				routes: [],
				requests: [],
				work: [],
				runtime: [],
				reminders: [],
				criticalIds: new Set<string>(),
				scheduledIds: new Set<string>(),
			};
		const candidates = [
			...new Map(
				[
					...(inbox.data?.data ?? []),
					...(earlierEnabled
						? (earlier.data?.pages.flatMap((page) => page.data) ?? [])
						: []),
					...(approvalRequests?.data?.data ?? []),
				].map((row) => [row.request.id, row]),
			).values(),
		];
		const routes: DeckRoutingReceipt[] = [];
		const projected = projectDeckCards({
			requests: candidates,
			work: workApprovals.data?.data ?? [],
			runtime: runtimeApprovals ?? [],
			model: learning.data,
			now,
			timeZone,
			routing,
			destination,
			onRoute: (route) => routes.push(route),
		});
		const requests = projected.flatMap((card) =>
			card.interaction ? [card.interaction] : [],
		);
		return {
			routes,
			requests,
			work: projected.flatMap((card) =>
				card.workApproval ? [card.workApproval] : [],
			),
			runtime: projected.flatMap((card) =>
				card.runtimeApproval ? [card.runtimeApproval] : [],
			),
			reminders: openCommitmentReminders(candidates),
			criticalIds: new Set(
				routes.filter((row) => row.reason === "critical").map((row) => row.id),
			),
			scheduledIds: new Set(
				requests
					.filter((row) => cardScheduleDates(row.request).length > 0)
					.map((row) => row.request.id),
			),
		};
	}, [
		enabled,
		inbox.data,
		earlierEnabled,
		earlier.data,
		approvalRequests?.data,
		workApprovals.data,
		runtimeApprovals,
		learning.data,
		now,
		timeZone,
		routing,
		destination,
	]);
	useDeckRoutingAudit(queue.routes);
	const { requests, work, runtime } = queue;
	const runtimeData = useMemo(
		() => (approvals.data ? { ...approvals.data, data: runtime } : undefined),
		[approvals.data, runtime],
	);
	const queuePending = Boolean(
		inbox.isPending ||
		earlierPending ||
		approvalRequests?.isPending ||
		workApprovals.isPending ||
		(!config?.projectId && approvals.isPending),
	);
	const queueFailed = Boolean(
		inbox.isError ||
		earlierFailed ||
		approvalRequests?.isError ||
		workApprovals.isError ||
		(!config?.projectId && approvals.isError),
	);
	return {
		inbox,
		now,
		timeZone,
		learningModel: learning.data,
		reminders: queue.reminders,
		refetch: () =>
			Promise.all([
				learning.refetch(),
				inbox.refetch(),
				...(earlierEnabled ? [earlier.refetch()] : []),
				...(approvalRequests ? [approvalRequests.refetch()] : []),
				workApprovals.refetch(),
				...(!config?.projectId ? [approvals.refetch()] : []),
				factories.refetch(),
			]),
		approvalRequests,
		pendingRuntimeApprovals: runtimeApprovals,
		approvals: {
			...approvals,
			data: runtimeData,
		},
		workApprovals,
		requests,
		criticalIds: queue.criticalIds,
		scheduledIds: queue.scheduledIds,
		work,
		factoryPending: factories.pending,
		factoryCards: factories.cards,
		factoryWaiting: factories.waiting,
		factoryCount: factories.count,
		count: requests.length + work.length + runtime.length + factories.count,
		queuePending,
		queueFailed,
		queueError:
			inbox.error ??
			(earlierFailed ? earlier.error : null) ??
			approvalRequests?.error ??
			workApprovals.error ??
			(config?.projectId ? null : approvals.error) ??
			learning.error,
		pending: factories.pending || learning.isPending || queuePending,
		failed: factories.failed || learning.isError || queueFailed,
		more: Boolean(
			factories.more ||
			(earlierEnabled && (earlier.isPending || earlier.hasNextPage)) ||
			approvalRequests?.data?.hasMore ||
			workApprovals.data?.hasMore ||
			(!config?.projectId && approvals.data?.pagination?.hasMore),
		),
	};
}
