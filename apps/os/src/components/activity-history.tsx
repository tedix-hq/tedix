import { LIVE_QUERY_META } from "@/lib/live-meta";
import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { actionHistoryEntries } from "@/components/activity-history-action-entries";
import { approvalHistoryEntries } from "@/components/activity-history-approval-entries";
import type { HistoryFilter } from "@/components/activity-history-entry";
import {
	EMPTY_COPY,
	HISTORY_FILTERS,
	filterHistory,
} from "@/components/activity-history-filters";
import { PartialFailure } from "@/components/activity-history-partial-failure";
import { MachineProfileSuggestions } from "@/components/machine-profile-suggestions";
import { HistoryRow } from "@/components/activity-history-row";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	approvalExecutionAttentionQueryOptions,
	approvalHistoryQueryOptions,
	recentToolActivityQueryOptions,
} from "@/lib/query-options/approvals";
import { orpcErrorCode } from "@/lib/orpc-error";

export function ActivityHistory({
	tediNames,
	only,
	canRetry = false,
	attentionOnly = false,
	workspaceId = null,
}: {
	tediNames: Record<string, string>;
	/** Show only decisions on requests made in this workspace. */
	workspaceId?: string | null;
	/** Show one kind of entry and no filter control. */
	only?: Exclude<HistoryFilter, "all">;
	/** The signed-in person may try a failed approved call again (owner or admin). */
	canRetry?: boolean;
	attentionOnly?: boolean;
}) {
	const [chosen, setFilter] = useState<HistoryFilter>("all");
	// A tool call does not record the workspace it ran for, so one
	// workspace's history lists decisions only.
	const showActions = !attentionOnly && workspaceId === null;
	const filter =
		only ?? (chosen === "actions" && !showActions ? "all" : chosen);
	const [offset, setOffset] = useState(0);
	const readApprovals = attentionOnly || filter !== "actions";
	const readActions = showActions && (filter === "all" || filter === "actions");
	const approvals = useQuery({
		enabled: readApprovals,
		staleTime: 15_000,
		...(attentionOnly
			? approvalExecutionAttentionQueryOptions(offset)
			: approvalHistoryQueryOptions(
					workspaceId ?? undefined,
					filter === "approvals",
				)),
		meta: LIVE_QUERY_META,
	});
	// Tool activity needs analytics access; without it History still shows
	// available approval decisions.
	const actions = useQuery({
		...recentToolActivityQueryOptions(),
		meta: LIVE_QUERY_META,
		retry: false,
		staleTime: 15_000,
		enabled: readActions,
	});
	const history = filterHistory(
		[
			...approvalHistoryEntries(approvals.data?.data ?? [], tediNames),
			...(showActions ? actionHistoryEntries(actions.data?.items ?? []) : []),
		],
		attentionOnly ? "all" : filter,
	);
	const entries = attentionOnly
		? history.filter((entry) => entry.needsAttention)
		: history;
	const loadingApprovals = readApprovals && approvals.isPending;
	const loadingActions = readActions && actions.isPending;
	const loading = loadingApprovals || loadingActions;
	const approvalsHidden = readApprovals && approvals.isError;
	const actionsHidden = readActions && actions.isError;
	const failed =
		(!readApprovals || approvals.isError) && (!readActions || actions.isError);
	const retryFailedReads = () => {
		if (approvalsHidden) void approvals.refetch();
		if (actionsHidden) void actions.refetch();
	};
	const retrying = approvals.isFetching || actions.isFetching;
	if (
		attentionOnly &&
		!approvals.isPending &&
		!approvals.isError &&
		offset === 0 &&
		entries.length === 0
	)
		return null;
	return (
		<div className="grid min-w-0">
			{!attentionOnly &&
			(filter === "all" || filter === "approvals") &&
			approvals.isSuccess ? (
				<MachineProfileSuggestions approvals={approvals.data.data} />
			) : null}
			{!attentionOnly ? (
				<Text as="p" className="m-0 px-4 pt-3" role="caption" tone="secondary">
					{workspaceId === null
						? "Approval decisions and app actions across your organization."
						: "Recent decisions on requests made in this workspace. App tool calls are listed under Everywhere."}
				</Text>
			) : null}
			{attentionOnly ? (
				<Text as="h2" className="m-0 px-4 pt-3" role="label" tone="strong">
					Approved actions that need attention
				</Text>
			) : null}
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 pt-3">
				{only || attentionOnly ? null : (
					<SegmentedControl
						ariaLabel="Show in history"
						className="sm:w-fit"
						compact
						fill
						onValueChange={setFilter}
						options={
							showActions
								? HISTORY_FILTERS
								: HISTORY_FILTERS.filter(({ value }) => value !== "actions")
						}
						value={filter}
					/>
				)}
				<Text
					as="span"
					className="shrink-0 tabular-nums"
					role="label"
					tone="secondary"
				>
					{`${entries.length} shown`}
					{loading
						? ` · Loading ${loadingApprovals && loadingActions ? "decisions and actions" : loadingApprovals ? "decisions" : "actions"}…`
						: ""}
				</Text>
			</div>
			{failed && entries.length > 0 ? (
				<PartialFailure
					message="History could not be refreshed. Showing earlier results."
					onRetry={retryFailedReads}
					retrying={retrying}
				/>
			) : null}
			{failed && entries.length === 0 ? (
				<div className="px-4 py-3">
					<LoadError
						error={approvals.error ?? actions.error}
						onRetry={retryFailedReads}
						retrying={retrying}
						title="History could not be loaded"
					/>
				</div>
			) : loading && entries.length === 0 ? (
				<div className="px-4 pb-3" role="status" aria-label="Loading history">
					<ListSkeleton />
				</div>
			) : entries.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					description={
						workspaceId !== null && filter === "all"
							? "Requests made in this workspace appear here once they are approved, rejected or expire."
							: EMPTY_COPY[filter].body
					}
					icon={
						<ClockCounterClockwise
							aria-hidden
							className="text-kumo-subtle"
							size={24}
						/>
					}
					title={
						workspaceId !== null && filter === "all"
							? "No decisions in this workspace yet"
							: EMPTY_COPY[filter].title
					}
				/>
			) : (
				<ol
					aria-label="Activity and approvals history"
					className="m-0 grid list-none p-0"
				>
					{entries.map((entry) => (
						<HistoryRow canRetry={canRetry} entry={entry} key={entry.key} />
					))}
				</ol>
			)}
			{attentionOnly && (offset > 0 || approvals.data?.pagination.hasMore) ? (
				<div className="flex gap-2 px-4 py-2">
					<Button
						disabled={offset === 0}
						onClick={() => setOffset(Math.max(0, offset - 50))}
					>
						Previous
					</Button>
					<Button
						disabled={!approvals.data?.pagination.hasMore}
						onClick={() => setOffset(offset + 50)}
					>
						Next
					</Button>
				</div>
			) : null}
			{approvalsHidden && !failed ? (
				<PartialFailure
					message="Decisions could not be loaded. Available actions are shown."
					onRetry={() => void approvals.refetch()}
					retrying={approvals.isFetching}
				/>
			) : null}
			{actionsHidden && !failed ? (
				orpcErrorCode(actions.error) === "FORBIDDEN" ? (
					<Text className="m-0 px-4 pb-3" role="label" tone="secondary">
						Your role can’t view app actions.
					</Text>
				) : (
					<PartialFailure
						message="App actions could not be loaded."
						onRetry={() => void actions.refetch()}
						retrying={actions.isFetching}
					/>
				)
			) : null}
		</div>
	);
}
