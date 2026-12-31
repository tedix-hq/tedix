import { useQuery } from "@tanstack/react-query";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import {
	clearableExpiredApprovalsQueryOptions,
	focusedApprovalQueryOptions,
	pendingApprovalsQueryOptions,
} from "@/lib/query-options/approvals";
import {
	homeRunSetQueryOptions,
	pendingHomeDelegationsQueryOptions,
} from "@/lib/query-options/home";
import { workPendingApprovalsQueryOptions } from "@/lib/query-options/work";
import { useTediNames } from "@/lib/use-tedi-names";
import {
	approvalAttentionCount,
	isDecidableWorkApproval,
} from "@/lib/work-counts";
import { workRefreshOptions } from "@/lib/work-refresh";
import { homeApprovalItem, runtimeApprovalItem } from "./approval-inbox-items";
import { decisionReason } from "./activity-history-approval-entries";
import {
	approvalsForAuthority,
	hasOsApprovalAuthority,
	isActionableRuntimeApproval,
} from "./chat-approval-authority";
import { approvalsFromRunSet } from "./chat-approvals-from-run-set";

function isActionableHomeApproval(approval: {
	decisionMode?: "approve_or_reject" | "no_action";
	expired?: boolean;
}): boolean {
	return (
		approval.expired !== true &&
		(approval.decisionMode ?? "approve_or_reject") === "approve_or_reject"
	);
}

export function useApprovalInboxQueries({
	conversationId,
	workspaceId,
	focusApprovalId,
	showExpired,
}: {
	conversationId: string | null;
	workspaceId: string | null;
	focusApprovalId?: string;
	showExpired: boolean;
}) {
	const tediNames = useTediNames();
	const context = useQuery(operationalContextQueryOptions());
	const authority = context.data?.authority;
	const runSet = useQuery({
		...homeRunSetQueryOptions(conversationId ?? ""),
		// The thread and realtime own this read. Global holds below also cover
		// conversations without a mounted thread.
		enabled: false,
	});
	const runtime = useQuery({
		...pendingApprovalsQueryOptions(),
		...workRefreshOptions,
	});
	const clearableExpired = useQuery({
		...clearableExpiredApprovalsQueryOptions(),
		...workRefreshOptions,
		enabled: showExpired,
	});
	const focused = useQuery({
		...focusedApprovalQueryOptions(focusApprovalId),
		...workRefreshOptions,
		enabled: Boolean(focusApprovalId),
	});
	const workStart = useQuery({
		...workRefreshOptions,
		...workPendingApprovalsQueryOptions(),
	});
	const workStartPending = (workStart.data?.data ?? []).filter(
		isDecidableWorkApproval,
	);
	const pendingHome = useQuery({
		...pendingHomeDelegationsQueryOptions(),
		...workRefreshOptions,
	});
	const homeApprovals = runSet.data?.runSet
		? approvalsForAuthority(
				approvalsFromRunSet(runSet.data.runSet),
				authority,
			).filter(isActionableHomeApproval)
		: [];
	const scopedRuntime = useQuery({
		...pendingApprovalsQueryOptions(workspaceId ?? undefined),
		...workRefreshOptions,
		enabled: workspaceId !== null,
	});
	const scopedHome = useQuery({
		...pendingHomeDelegationsQueryOptions(workspaceId ?? undefined),
		...workRefreshOptions,
		enabled: workspaceId !== null,
	});
	const canDecide = hasOsApprovalAuthority(authority);
	/** One list from a pending-holds read and a runtime read. */
	const collect = (
		pendingRunSet: NonNullable<typeof pendingHome.data>["runSet"] | undefined,
		runtimeData: readonly ApprovalRequest[],
		conversationApprovals: readonly (typeof homeApprovals)[number][],
	) => {
		const otherHomeApprovals = pendingRunSet
			? approvalsForAuthority(
					approvalsFromRunSet(pendingRunSet),
					authority,
				).filter(
					(approval) =>
						isActionableHomeApproval(approval) &&
						!conversationApprovals.some(
							(current) => current.approvalId === approval.approvalId,
						),
				)
			: [];
		// A parked Home write is listed by both sources; show it once, as the
		// Home card that names the tool and arguments.
		const homeApprovalIds = new Set(
			[...conversationApprovals, ...otherHomeApprovals].map(
				(a) => a.approvalId,
			),
		);
		const runtimeRows = runtimeData.filter(
			(approval) => canDecide && !homeApprovalIds.has(approval.id),
		);
		const runtimeApprovals = runtimeRows.filter(isActionableRuntimeApproval);
		return {
			items: [
				...[...conversationApprovals, ...otherHomeApprovals].map(
					homeApprovalItem,
				),
				...runtimeApprovals.map((approval) =>
					runtimeApprovalItem(approval, tediNames),
				),
			],
			home: conversationApprovals.length + otherHomeApprovals.length,
			runtime: runtimeApprovals.length,
		};
	};
	const pending = runtime.data?.data ?? [];
	const focusedRow = focused.data?.data[0];
	const everywhere = collect(
		pendingHome.data?.runSet,
		focusedRow?.status === "pending" &&
			!pending.some((approval) => approval.id === focusedRow.id)
			? [...pending, focusedRow]
			: pending,
		homeApprovals,
	);
	const { items } = everywhere;
	const inWorkspace =
		workspaceId === null
			? null
			: collect(scopedHome.data?.runSet, scopedRuntime.data?.data ?? [], []);
	const expired =
		showExpired && canDecide
			? (clearableExpired.data?.data ?? []).map((approval) =>
					runtimeApprovalItem(approval, tediNames),
				)
			: [];
	const count = approvalAttentionCount({
		home: everywhere.home,
		runtime: everywhere.runtime,
		work: workStartPending.length,
	});
	const runtimeTotal = runtime.data?.pagination?.total ?? 0;
	const runtimeShown = runtime.data?.data.length ?? 0;

	return {
		items,
		workStartPending,
		expired,
		focusedExpired:
			canDecide && focusedRow?.review.timeout.expired
				? runtimeApprovalItem(focusedRow, tediNames)
				: null,
		/** The opened request, when someone has already answered it. */
		focusedDecided:
			canDecide &&
			focusedRow &&
			focusedRow.status !== "pending" &&
			!focusedRow.review.timeout.expired
				? {
						item: runtimeApprovalItem(focusedRow, tediNames),
						status: focusedRow.status,
						at: focusedRow.resolvedAt,
						reason: decisionReason(focusedRow),
					}
				: null,
		count,
		/** What waits in the one workspace asked for; null without one. */
		workspace: inWorkspace && {
			items: inWorkspace.items,
			count: inWorkspace.home + inWorkspace.runtime,
			loading:
				(conversationId !== null && runSet.isLoading) ||
				scopedRuntime.isPending,
		},
		/** More runtime requests exist than one read returns. */
		hidden: Math.max(0, runtimeTotal - runtimeShown),
		tediNames,
		canDecide,
		loading:
			(conversationId !== null && runSet.isLoading) ||
			runtime.isPending ||
			workStart.isPending ||
			(Boolean(focusApprovalId) && focused.isPending),
		readError:
			runtime.error ?? workStart.error ?? focused.error ?? scopedRuntime.error,
		readRetrying:
			runtime.isFetching ||
			workStart.isFetching ||
			focused.isFetching ||
			scopedRuntime.isFetching,
		retryReads: () =>
			Promise.all([
				...(runtime.isError ? [runtime.refetch({ cancelRefetch: false })] : []),
				...(scopedRuntime.isError
					? [scopedRuntime.refetch({ cancelRefetch: false })]
					: []),
				...(focused.isError ? [focused.refetch({ cancelRefetch: false })] : []),
				...(workStart.isError
					? [workStart.refetch({ cancelRefetch: false })]
					: []),
			]),
	};
}
