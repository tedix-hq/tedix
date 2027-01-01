import { requestCoverLine } from "@/lib/request-cover";
import { replyOnly } from "@tedix/api-contract/utils/decision-answer-copy";
import { decisionCardPresentation } from "./decision-card-copy";
import {
	WorkListSkeleton,
	WorkReadFailure,
	WorkEmpty,
} from "@/components/work-surface-primitives";
import {
	interactionContextLabel,
	interactionSubject,
} from "@/lib/work-interaction-display";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { Badge } from "@/components/kumo/badge";
import { questionWithdrawal } from "@/lib/decision-outcome";
import { sentenceCase } from "@/lib/format";
import { germanCopy } from "@/shared/os-copy-de";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	recentWorkWithdrawalsQueryOptions,
	workInteractionsQueryOptions,
	workUrgentInteractionsQueryOptions,
} from "@/lib/query-options/work-operations";
import {
	useEpicOptions,
	useProjectOptions,
} from "@/components/work-form-pickers";
import { workPrincipalTooltip } from "@/lib/work-display";
import { NeedsYouNowSection } from "@/components/needs-you-now-section";
import type { WorkQuestionsView } from "@/components/work-interactions-filters";
import {
	EarlierTurnsToggle,
	RequestRowMenu,
	requestHref,
	requestRowActions,
	requestRowActionsLabel,
	requestRows,
	requestSender,
	requestStatus,
	useExpandedGroups,
	type InteractionRow,
} from "@/components/request-rows";
import {
	namedWorkPrincipal,
	useWorkPrincipalNames,
	useCursorPaging,
	PageControls,
} from "./work-operations-shared";

export function WorkInteractionsList({
	search,
	paging,
}: {
	search: WorkQuestionsView;
	paging: ReturnType<typeof useCursorPaging<{ at: string; id: string }>>;
}) {
	const listView = search.view;
	const groups = useExpandedGroups();
	const interactionOptions = workInteractionsQueryOptions(
		paging.cursor,
		listView,
		search.state === "open" ? ["open"] : undefined,
	);
	const query = useQuery({ ...interactionOptions, meta: LIVE_QUERY_META });
	const urgentQuery = useQuery({
		...workUrgentInteractionsQueryOptions(),
		enabled: listView === "inbox",
	});
	// A question Tedix withdrew leaves Open at once; its sender still has to see why.
	const showWithdrawn =
		listView === "outbox" && search.state === "open" && !paging.hasPrevious;
	const withdrawnQuery = useInfiniteQuery({
		...recentWorkWithdrawalsQueryOptions(),
		enabled: showWithdrawn,
	});
	const withdrawnRows = showWithdrawn
		? (withdrawnQuery.data?.pages.flatMap((page) => page.data) ?? [])
		: [];
	const hasWithdrawals =
		showWithdrawn && (withdrawnRows.length > 0 || withdrawnQuery.hasNextPage);
	const queueRows = query.data?.data ?? [];
	const closedIds = new Set(
		queueRows
			.filter((row) => row.effectiveState !== "open")
			.map((row) => row.request.id),
	);
	const urgentRows =
		listView === "inbox"
			? (urgentQuery.data?.data ?? []).filter(
					(row) =>
						row.effectiveState === "open" && !closedIds.has(row.request.id),
				)
			: [];
	const urgentIds = new Set(urgentRows.map((row) => row.request.id));
	const visibleRows = queueRows.filter((row) => !urgentIds.has(row.request.id));
	const names = useWorkPrincipalNames(
		(queueRows[0] ?? urgentRows[0] ?? withdrawnRows[0])?.request.orgId,
	);
	const epicOptions = useEpicOptions();
	const projectOptions = useProjectOptions();
	const currentRows = visibleRows.filter(
		(row) => row.effectiveState !== "expired",
	);
	const expiredRows = visibleRows.filter(
		(row) => row.effectiveState === "expired",
	);
	const toTableRows = (rows: InteractionRow[]) => {
		const shown = new Set<string>();
		return requestRows(rows, groups, listView === "inbox")
			.filter(({ row }) => {
				const groupId = row.request.metadata.questionGroupId;
				if (listView !== "outbox" || typeof groupId !== "string") return true;
				if (shown.has(groupId)) return false;
				shown.add(groupId);
				return true;
			})
			.map(({ row, earlierCount }) => {
				const { request, effectiveState, workItem, responseCount } = row;
				const sharedQuestion =
					listView === "outbox" &&
					typeof request.metadata.questionGroupId === "string";
				const sender = requestSender(row, names);
				const withdrawal = questionWithdrawal(request.metadata);
				const reply =
					effectiveState === "open" && replyOnly(request)
						? decisionCardPresentation(request, false)
						: undefined;
				const context = (
					<Text as="p" role="label" tone="secondary" className="break-words">
						{interactionContextLabel(request, {
							workItemTitle: workItem?.title,
							epicTitle: epicOptions.options.find(
								(option) => option.value === request.caseId,
							)?.label,
							projectName: projectOptions.options.find(
								(option) => option.value === request.projectId,
							)?.label,
						})}{" "}
						· {sentenceCase(request.kind)}
						{effectiveState === "expired" && withdrawal ? (
							<span className="block">{withdrawal.line}</span>
						) : null}
						{row.cover ? (
							<span className="block" data-request-cover>
								{requestCoverLine(row.cover)}
							</span>
						) : null}
						{reply?.version === 2 && reply.effectStatus === "unknown" ? (
							<span className="block">{reply.body}</span>
						) : null}
					</Text>
				);
				const target = (
					<span
						title={workPrincipalTooltip(
							request.requestedFromType,
							request.requestedFromId,
							names,
						)}
					>
						{namedWorkPrincipal(
							request.requestedFromType,
							request.requestedFromId,
							names,
						)}
					</span>
				);
				const toggle = (
					<EarlierTurnsToggle
						count={earlierCount}
						expanded={groups.isExpanded(request.id)}
						onToggle={() => groups.toggle(request.id)}
					/>
				);
				return {
					row,
					context,
					target: sharedQuestion ? "See recipients" : target,
					toggle,
					sender,
					responseCount: sharedQuestion ? null : responseCount,
					state: sharedQuestion ? (
						<Badge>Shared question</Badge>
					) : (
						requestStatus(request, effectiveState)
					),
				};
			});
	};
	const columns: TableColumn<ReturnType<typeof toTableRows>[number]>[] = [
		{
			header: "Request",
			cellClassName: "whitespace-normal",
			accessor: ({ row, context, toggle }) => (
				<>
					<Link variant="record" href={requestHref(row.request.id)}>
						{interactionSubject(row.request)}
					</Link>
					{context}
					{toggle}
				</>
			),
		},
		{ header: "State", accessor: "state" },
		{ header: "From", accessor: "sender" },
		{ header: "To", accessor: "target" },
		{
			header: "Responses",
			accessor: ({ responseCount }) => responseCount ?? "—",
		},
	];
	const requestTable = (rows: InteractionRow[], label: string) => (
		<DataTable
			data={toTableRows(rows)}
			columns={columns}
			rowKey={({ row }) => row.request.id}
			rowActions={({ row }) => requestRowActions(row)}
			rowActionsLabel={({ row }) => requestRowActionsLabel(row)}
			scrollLabel={label}
			collectionItem={({
				row,
				context,
				target,
				toggle,
				sender,
				responseCount,
				state,
			}) => (
				<li
					className="grid min-w-0 gap-1 px-3 py-2"
					data-mobile-interaction-row
				>
					<div className="flex min-w-0 items-center justify-between gap-2">
						<Link
							variant="record"
							href={requestHref(row.request.id)}
							className="flex min-h-11 min-w-0 flex-1 items-center py-1 font-medium leading-snug"
						>
							<span className="line-clamp-2 break-words">
								{interactionSubject(row.request)}
							</span>
						</Link>
						{state}
						<RequestRowMenu row={row} />
					</div>
					{context}
					<Text as="p" role="label" tone="secondary" className="break-words">
						From {sender} ·{" "}
						{responseCount === null ? (
							target
						) : (
							<>
								To {target} ·{" "}
								{responseCount === 1
									? "1 response"
									: `${responseCount} responses`}
							</>
						)}
					</Text>
					{toggle}
				</li>
			)}
		/>
	);
	const queueTitle =
		listView === "inbox"
			? germanCopy("Assigned to me", "An mich")
			: listView === "outbox"
				? germanCopy("Requested by me", "Von mir")
				: germanCopy("Organization requests", "Anfragen der Organisation");
	return (
		<>
			{listView === "inbox" && urgentQuery.isError && (
				<WorkReadFailure
					title="Urgent requests unavailable"
					error={urgentQuery.error}
					onRetry={() => urgentQuery.refetch()}
					retrying={urgentQuery.isFetching}
				/>
			)}
			<NeedsYouNowSection rows={urgentRows} names={names} />
			<PageSection aria-labelledby="interaction-queue-title">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="interaction-queue-title">
							{queueTitle}
						</SectionTitle>
					</SectionHeading>
				</SectionHeader>
				{query.isPending ? (
					<WorkListSkeleton />
				) : query.isError ? (
					<WorkReadFailure
						title="Requests unavailable"
						error={query.error}
						onRetry={() => query.refetch()}
						retrying={query.isFetching}
					/>
				) : visibleRows.length === 0 &&
				  !hasWithdrawals &&
				  (!showWithdrawn || withdrawnQuery.isSuccess) ? (
					<WorkEmpty
						title={
							listView === "inbox"
								? urgentRows.length
									? "No other requests assigned to you"
									: "Nothing assigned to you"
								: listView === "outbox"
									? search.state === "open"
										? "No open requests from you"
										: "No requests from you"
									: search.state === "open"
										? "No open organization requests"
										: "No organization requests"
						}
						description={
							listView === "inbox" && search.state === "all"
								? germanCopy(
										"See your sent requests under Requested by me.",
										"Gesendete Anfragen findest du unter „Von mir“.",
									)
								: search.state === "open"
									? germanCopy(
											"Choose All to see past requests.",
											"Unter „Alle“ findest du frühere Anfragen.",
										)
									: germanCopy(
											"Choose Ask for input to send a request.",
											"Mit „Rückfrage stellen“ sendest du eine Anfrage.",
										)
						}
					/>
				) : (
					<>
						{currentRows.length > 0 && requestTable(currentRows, "Requests")}
						{expiredRows.length > 0 && (
							<>
								<Text as="h3" role="section">
									Expired requests
								</Text>
								{requestTable(expiredRows, "Expired requests")}
							</>
						)}
					</>
				)}
				{query.data?.hasMore ? (
					<PageControls
						label="request"
						hasPrevious={paging.hasPrevious}
						hasNext={Boolean(query.data.nextCursor)}
						onPrevious={paging.reset}
						onBack={paging.previous}
						onNext={() => {
							if (query.data?.nextCursor) paging.next(query.data.nextCursor);
						}}
					/>
				) : paging.hasPrevious ? (
					<PageControls
						label="request"
						hasPrevious
						hasNext={false}
						onPrevious={paging.reset}
						onBack={paging.previous}
						onNext={() => undefined}
					/>
				) : null}
				{showWithdrawn && withdrawnQuery.isPending && !query.isPending && (
					<WorkListSkeleton />
				)}
				{showWithdrawn && withdrawnQuery.isError && !withdrawnQuery.data && (
					<WorkReadFailure
						title={germanCopy(
							"Withdrawn requests unavailable",
							"Zurückgezogene Anfragen nicht verfügbar",
						)}
						error={withdrawnQuery.error}
						onRetry={() => withdrawnQuery.refetch()}
						retrying={withdrawnQuery.isFetching}
					/>
				)}
				{hasWithdrawals && (
					<>
						<Text as="h3" role="section">
							{germanCopy(
								"Withdrawn in the last 7 days",
								"In den letzten 7 Tagen zurückgezogen",
							)}
						</Text>
						{withdrawnRows.length > 0 &&
							requestTable(withdrawnRows, "Withdrawn requests")}
						{withdrawnQuery.hasNextPage && (
							<Button
								type="button"
								variant="outline"
								disabled={withdrawnQuery.isFetching}
								onClick={() =>
									void withdrawnQuery.fetchNextPage({ cancelRefetch: false })
								}
							>
								{withdrawnQuery.isFetchingNextPage
									? germanCopy(
											"Loading older withdrawals…",
											"Ältere Rücknahmen werden geladen…",
										)
									: withdrawnQuery.isFetchNextPageError
										? germanCopy(
												"Retry loading older withdrawals",
												"Ältere Rücknahmen erneut laden",
											)
										: germanCopy(
												"Show older withdrawals",
												"Ältere Rücknahmen anzeigen",
											)}
							</Button>
						)}
					</>
				)}
			</PageSection>
		</>
	);
}
