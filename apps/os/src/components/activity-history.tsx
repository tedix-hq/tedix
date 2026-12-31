import { LIVE_QUERY_META } from "@/lib/live-meta";
import { ClockCounterClockwise } from "@phosphor-icons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { actionHistoryEntries } from "@/components/activity-history-action-entries";
import { approvalHistoryEntries } from "@/components/activity-history-approval-entries";
import type { HistoryFilter } from "@/components/activity-history-entry";
import {
	EMPTY_COPY,
	historyFilters,
	filterHistory,
} from "@/components/activity-history-filters";
import { PartialFailure } from "@/components/activity-history-partial-failure";
import { MachineProfileSuggestions } from "@/components/machine-profile-suggestions";
import { HistoryRow } from "@/components/activity-history-row";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	approvalExecutionAttentionQueryOptions,
	approvalHistoryQueryOptions,
	HISTORY_PAGE_SIZE,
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
	const [chosen, setChosen] = useState<HistoryFilter>("all");
	// A tool call does not record the workspace it ran for, so one
	// workspace's history lists decisions only.
	const showActions = !attentionOnly && workspaceId === null;
	const filter =
		only ?? (chosen === "actions" && !showActions ? "all" : chosen);
	const [offset, setOffset] = useState(0);
	const setFilter = (next: HistoryFilter) => {
		setChosen(next);
		setOffset(0);
	};
	const [typed, setTyped] = useState("");
	const [search, setSearch] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => {
			if (typed.trim() === search) return;
			setSearch(typed.trim());
			setOffset(0);
		}, 300);
		return () => clearTimeout(timer);
	}, [typed, search]);
	const readApprovals = attentionOnly || filter !== "actions";
	const searching = readApprovals && search !== "";
	// Search and older pages cover decisions; app actions list only the newest.
	const readActions =
		showActions &&
		(filter === "actions" || (filter === "all" && !search && offset === 0));
	const approvals = useQuery({
		enabled: readApprovals,
		staleTime: 15_000,
		...(attentionOnly
			? approvalExecutionAttentionQueryOptions(offset)
			: approvalHistoryQueryOptions({
					workspaceId: workspaceId ?? undefined,
					history:
						filter === "approvals"
							? "decisions"
							: filter === "automatic"
								? "automatic"
								: "all",
					search,
					offset,
				})),
		placeholderData: keepPreviousData,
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
			...(readActions ? actionHistoryEntries(actions.data?.items ?? []) : []),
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
			!search &&
			offset === 0 &&
			(filter === "all" || filter === "approvals") &&
			approvals.isSuccess ? (
				<MachineProfileSuggestions approvals={approvals.data.data} />
			) : null}
			{!attentionOnly ? (
				<Text as="p" className="m-0 px-4 pt-3" role="caption" tone="secondary">
					{workspaceId === null
						? germanCopy(
								"Approval decisions and app actions across your organization. Your answers to questions and review cards are in Work → Needs you → Filter → Decision history.",
								"Entscheidungen und App-Aktionen in deiner Organisation. Deine Antworten auf Fragen und Prüfkarten findest du unter Aufgaben → Für dich → Filter → Entscheidungsverlauf.",
							)
						: germanCopy(
								"Decisions on requests made in this workspace. App tool calls are listed under Everywhere.",
								"Entscheidungen zu Anfragen aus diesem Arbeitsbereich. App-Aktionen findest du unter „Überall“.",
							)}
				</Text>
			) : null}
			{attentionOnly ? (
				<Text as="h2" className="m-0 px-4 pt-3" role="label" tone="strong">
					{germanCopy(
						"Approved actions that need attention",
						"Genehmigte Aktionen, die deine Aufmerksamkeit brauchen",
					)}
				</Text>
			) : null}
			{!attentionOnly && filter !== "actions" ? (
				<div className="px-4 pt-3">
					<SearchInput
						aria-label={germanCopy(
							"Search decisions",
							"Entscheidungen durchsuchen",
						)}
						maxLength={200}
						onChange={(event) => setTyped(event.currentTarget.value)}
						placeholder={germanCopy(
							"Search recipient, subject or app",
							"Nach Empfänger, Betreff oder App suchen",
						)}
						value={typed}
					/>
				</div>
			) : null}
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pb-2 pt-3">
				{only || attentionOnly ? null : (
					<SegmentedControl
						ariaLabel={germanCopy("Show in history", "Im Verlauf anzeigen")}
						className="sm:w-fit"
						compact
						fill
						onValueChange={setFilter}
						options={
							showActions
								? historyFilters()
								: historyFilters().filter(({ value }) => value !== "actions")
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
					{germanCopy(`${entries.length} shown`, `${entries.length} angezeigt`)}
					{loading
						? germanCopy(
								` · Loading ${loadingApprovals && loadingActions ? "decisions and actions" : loadingApprovals ? "decisions" : "actions"}…`,
								` · ${loadingApprovals && loadingActions ? "Entscheidungen und Aktionen" : loadingApprovals ? "Entscheidungen" : "Aktionen"} werden geladen …`,
							)
						: ""}
				</Text>
			</div>
			{failed && entries.length > 0 ? (
				<PartialFailure
					message={germanCopy(
						"History could not be refreshed. Showing earlier results.",
						"Der Verlauf konnte nicht aktualisiert werden. Ältere Ergebnisse werden angezeigt.",
					)}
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
						title={germanCopy(
							"History could not be loaded",
							"Der Verlauf konnte nicht geladen werden",
						)}
					/>
				</div>
			) : loading && entries.length === 0 ? (
				<div
					className="px-4 pb-3"
					role="status"
					aria-label={germanCopy("Loading history", "Verlauf wird geladen")}
				>
					<ListSkeleton />
				</div>
			) : entries.length === 0 ? (
				<Empty
					appearance="inline"
					className="px-4! py-6!"
					description={
						searching
							? germanCopy(
									"Try a recipient, a word from the subject or an app name.",
									"Suche nach einem Empfänger, einem Stichwort aus dem Betreff oder einem App-Namen.",
								)
							: workspaceId !== null && filter === "all"
								? germanCopy(
										"Requests made in this workspace appear here once they are approved, rejected or expire.",
										"Hier erscheinen Anfragen aus diesem Arbeitsbereich, sobald sie genehmigt oder abgelehnt wurden oder abgelaufen sind.",
									)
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
						searching
							? germanCopy(
									"No decisions match your search",
									"Keine Entscheidungen passen zu deiner Suche",
								)
							: workspaceId !== null && filter === "all"
								? germanCopy(
										"No decisions in this workspace yet",
										"Noch keine Entscheidungen in diesem Arbeitsbereich",
									)
								: EMPTY_COPY[filter].title
					}
				/>
			) : (
				<ol
					aria-label={germanCopy(
						"Activity and approvals history",
						"Verlauf für Aktivitäten und Genehmigungen",
					)}
					className="m-0 grid list-none p-0"
				>
					{entries.map((entry) => (
						<HistoryRow canRetry={canRetry} entry={entry} key={entry.key} />
					))}
				</ol>
			)}
			{readApprovals && (offset > 0 || approvals.data?.pagination.hasMore) ? (
				<div className="flex gap-2 px-4 py-2">
					<Button
						disabled={offset === 0}
						onClick={() => setOffset(Math.max(0, offset - HISTORY_PAGE_SIZE))}
					>
						{germanCopy("Newer", "Neuere")}
					</Button>
					<Button
						disabled={!approvals.data?.pagination.hasMore}
						onClick={() => setOffset(offset + HISTORY_PAGE_SIZE)}
					>
						{germanCopy("Older", "Ältere")}
					</Button>
				</div>
			) : null}
			{approvalsHidden && !failed ? (
				<PartialFailure
					message={germanCopy(
						"Decisions could not be loaded. Available actions are shown.",
						"Entscheidungen konnten nicht geladen werden. Verfügbare Aktionen werden angezeigt.",
					)}
					onRetry={() => void approvals.refetch()}
					retrying={approvals.isFetching}
				/>
			) : null}
			{actionsHidden && !failed ? (
				orpcErrorCode(actions.error) === "FORBIDDEN" ? (
					<Text className="m-0 px-4 pb-3" role="label" tone="secondary">
						{germanCopy(
							"Your role can’t view app actions.",
							"Mit deiner Rolle kannst du keine App-Aktionen ansehen.",
						)}
					</Text>
				) : (
					<PartialFailure
						message={germanCopy(
							"App actions could not be loaded.",
							"App-Aktionen konnten nicht geladen werden.",
						)}
						onRetry={() => void actions.refetch()}
						retrying={actions.isFetching}
					/>
				)
			) : null}
		</div>
	);
}
import { germanCopy } from "@/shared/os-copy-de";
