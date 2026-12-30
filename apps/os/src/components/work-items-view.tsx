import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/kumo/button";
import { PageToolbar } from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { workOwnerName } from "@/components/work-item-status";
import {
	PRIORITY_ORDER,
	type WorkItemRow,
	type WorkItemsFilters,
} from "@/components/work-items-columns";
import { activeMemberOptions } from "@/components/work-form-pickers";
import {
	ActiveWorkFilters,
	MoreFilters,
	ReadinessFilters,
	WorkProjectKindFilters,
} from "@/components/work-items-filters";
import { TitleSearch } from "@/components/work-item-filter-controls";
import { WorkTable } from "@/components/work-items-table";
import { useWorkPrincipalDirectory } from "@/components/work-operations-hooks";
import { ListNoMatches, ListEmpty, ListState } from "@/components/list-state";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { useNow } from "@/lib/use-now";
import { useMediaQuery } from "@/lib/use-media-query";
import {
	workItemPagesQueryOptions,
	workItemListQueryOptions,
} from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	plannedWorkListInput,
	workListFilters,
	workTitleFilter,
} from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";

const due = (item: WorkItemRow) => item.dueDate ?? item.deadline;

/**
 * Urgent first; within one priority the nearest due date, undated last. A list
 * asked for by due date is in date order.
 */
function sortWorkItems<T extends WorkItemRow>(
	items: readonly T[],
	byDueDate: boolean,
): T[] {
	return [...items].sort(
		(a, b) =>
			(byDueDate ? (due(a) ?? "").localeCompare(due(b) ?? "") : 0) ||
			PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
			Number(!due(a)) - Number(!due(b)) ||
			(due(a) ?? "").localeCompare(due(b) ?? "") ||
			b.createdAt.localeCompare(a.createdAt),
	);
}

const DONE_STATUSES = ["completed", "cancelled"] as const;

export type PlannedWorkNavigation = {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
	toolbarLead?: ReactNode;
	sharedFilters?: boolean;
};

// An organization can link named capabilities to their setup or reference page.
const capabilityLinksSchema = z.record(
	z.string(),
	z.string().regex(/^\/(?!\/)[^\s\\]*$/),
);

export function PlannedWorkApp({
	navigation,
	config,
}: {
	navigation?: PlannedWorkNavigation;
	config?: Record<string, unknown>;
}) {
	const [filters, setFilters] = useState<WorkItemsFilters>({});
	const links = capabilityLinksSchema.safeParse(config?.capabilityLinks).data;
	return (
		<WorkItemsView
			{...(navigation ?? { filters, onFiltersChange: setFilters })}
			capabilityLinks={links}
		/>
	);
}

/**
 * The Work list as an operational table: accepted Work Items with title,
 * status, owner and executor, project, last update and run cost, filtered in
 * the URL. Proposed and finished ones show only when the status filter asks. With `done` it keeps finished Work Items,
 * completed unless the filter asks for cancelled ones.
 */
export function WorkItemsView({
	filters: requested,
	onFiltersChange,
	done = false,
	toolbarLead,
	capabilityLinks,
	sharedFilters = false,
}: {
	filters: WorkItemsFilters;
	onFiltersChange: (filters: WorkItemsFilters) => void;
	done?: boolean;
	/** The page's segmented filter, first in the one toolbar. */
	toolbarLead?: ReactNode;
	capabilityLinks?: Record<string, string>;
	sharedFilters?: boolean;
}) {
	useOsFormattingPreferences();
	const phone = useMediaQuery("(width < 40rem)");
	const compact = !done && phone;
	const now = useNow(!done && Boolean(requested.due), 60_000);
	const filters = done
		? {
				...requested,
				readiness: undefined,
				waitingFor: undefined,
				due: undefined,
				status:
					requested.status === "cancelled"
						? ("cancelled" as const)
						: ("completed" as const),
			}
		: {
				...requested,
				// Accepted is what Planned lists without a status.
				status:
					requested.status === "accepted" && !requested.due
						? undefined
						: requested.status,
			};
	const pages = useInfiniteQuery(
		workItemPagesQueryOptions({
			...(done
				? { ...workListFilters(filters), includeCost: true }
				: plannedWorkListInput(filters, new Date(now))),
		}),
	);
	const readinessCounts = done
		? undefined
		: pages.data?.pages[0]?.readinessCounts;
	const status = filters.status ?? (filters.due ? "open" : undefined);
	const showReadiness =
		!done &&
		(status === undefined ||
			status === "accepted" ||
			status === "open" ||
			Boolean(filters.readiness));
	const cappedResults =
		readinessCounts?.truncated && (filters.readiness || filters.waitingFor);
	const proposalSelection = {
		status: "proposed" as const,
		readiness: undefined,
		waitingFor: undefined,
	};
	const showProposalShortcut =
		!done && status !== "proposed" && status !== "open";
	const proposals = useQuery({
		...workItemListQueryOptions({
			...plannedWorkListInput(
				{ ...filters, ...proposalSelection },
				new Date(now),
			),
			includeCost: false,
			includeReadiness: false,
			includeWaitingFor: false,
			limit: 1,
		}),
		enabled: showProposalShortcut,
	});
	const proposalCount = proposals.isSuccess
		? proposals.data.pagination.total
		: 0;
	const loaded = useMemo(
		() => (pages.data?.pages ?? []).flatMap((page) => page.data),
		[pages.data],
	);
	const items = useMemo(
		() => (done ? loaded : sortWorkItems(loaded, Boolean(filters.due))),
		[done, loaded, filters.due],
	);
	const context = useOsOperationalContext();
	const {
		names: principalNames,
		members,
		tedis,
	} = useWorkPrincipalDirectory(
		context.data?.organization.id ?? loaded[0]?.orgId,
	);
	const total = pages.data?.pages[0]?.pagination.total ?? 0;
	const change = (next: Partial<WorkItemsFilters>) =>
		onFiltersChange({
			status: requested.status,
			project: filters.project,
			group: filters.group,
			goal: filters.goal,
			kind: filters.kind,
			executor: filters.executor,
			readiness: filters.readiness,
			waitingFor: filters.waitingFor,
			due: filters.due,
			q: filters.q,
			priority: filters.priority,
			owner: filters.owner,
			...next,
		});
	const owners = useMemo(() => {
		const byId = new Map(
			activeMemberOptions(members.data?.data ?? []).map(({ value, label }) => [
				value,
				label,
			]),
		);
		for (const tedi of tedis.data?.data ?? [])
			byId.set(tedi.id, tedi.displayName || tedi.name);
		for (const { accountableOwnerId, accountableOwnerType } of loaded) {
			if (accountableOwnerId && !byId.has(accountableOwnerId))
				byId.set(
					accountableOwnerId,
					workOwnerName(
						accountableOwnerType,
						accountableOwnerId,
						principalNames,
					),
				);
		}
		if (filters.owner && !byId.has(filters.owner))
			byId.set(
				filters.owner,
				workOwnerName(null, filters.owner, principalNames),
			);
		return Object.fromEntries(
			[...byId].sort((a, b) => a[1].localeCompare(b[1])),
		);
	}, [members.data, tedis.data, loaded, filters.owner, principalNames]);
	const statuses = done
		? DONE_STATUSES
		: filters.due
			? (["proposed", "accepted"] as const)
			: (["proposed", "completed", "cancelled"] as const);
	const filtered = Boolean(
		(done ? filters.status === "cancelled" : filters.status) ||
		workTitleFilter(filters.q) ||
		filters.priority ||
		filters.owner ||
		filters.project ||
		filters.kind ||
		filters.goal ||
		filters.group ||
		filters.executor ||
		filters.readiness ||
		filters.waitingFor ||
		filters.due,
	);
	const taskCount = `${formatCount(total)} ${total === 1 ? "task" : "tasks"}`;
	const summary = pages.hasNextPage
		? `Showing ${formatCount(items.length)} of ${cappedResults ? taskCount : formatCount(total)}`
		: taskCount;
	const proposalShortcut =
		showProposalShortcut || (!done && status === "proposed") ? (
			<>
				<Text
					tone="secondary"
					aria-live="polite"
					className={compact ? "sr-only" : undefined}
				>
					{status === "proposed"
						? "Proposed tasks are waiting for acceptance."
						: proposalCount === 1
							? "1 matching proposed task is hidden."
							: proposalCount > 1
								? `${proposalCount} matching proposed tasks are hidden.`
								: "This list excludes proposed tasks."}
				</Text>
				<Button
					variant="outline"
					size="sm"
					onClick={() =>
						status === "proposed"
							? change({ status: filters.due ? "accepted" : undefined })
							: change(proposalSelection)
					}
				>
					{status === "proposed"
						? "Hide proposed tasks"
						: "Show proposed tasks"}
				</Button>
			</>
		) : null;
	return (
		<ListLayout
			toolbarProps={{
				"aria-label": "Work filters",
				className: "flex flex-wrap items-center justify-between gap-2",
			}}
			filters={toolbarLead}
			toolbar={
				<div
					className={
						compact
							? `grid w-full items-center gap-2 ${proposalShortcut ? "grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-1"}`
							: "grid w-full grid-cols-2 items-center gap-2 lg:ms-auto lg:flex lg:w-auto"
					}
				>
					{sharedFilters ? null : (
						<div className="col-span-full min-w-0 lg:w-52">
							<TitleSearch value={filters.q} onChange={(q) => change({ q })} />
						</div>
					)}
					{!compact && (
						<WorkProjectKindFilters
							project={filters.project}
							kind={filters.kind}
							onChange={(next) => change(next)}
						/>
					)}
					<MoreFilters
						filters={filters}
						done={done}
						statuses={statuses}
						owners={owners}
						sharedFilters={sharedFilters}
						compact={compact}
						onClear={filtered ? () => onFiltersChange({}) : undefined}
						change={change}
					/>
					{compact && proposalShortcut}
				</div>
			}
		>
			{!compact && proposalShortcut ? (
				<PageToolbar appearance="inline">{proposalShortcut}</PageToolbar>
			) : null}
			{showReadiness && (
				<ReadinessFilters
					filters={filters}
					counts={pages.isError ? undefined : readinessCounts}
					mixedStatus={status === "open"}
					change={change}
				/>
			)}
			<ActiveWorkFilters
				filters={filters}
				done={done}
				owners={owners}
				change={change}
			/>
			<ListState
				query={{
					...pages,
					refetch: pages.isFetchNextPageError
						? pages.fetchNextPage
						: pages.refetch,
				}}
				label="Tasks"
				rows={8}
				rowClassName="h-12"
				isEmpty={!items.length}
				empty={
					filtered ? (
						<ListNoMatches
							title={OS_COPY.work.noMatch}
							description={
								cappedResults
									? "No matches among the first 500 accepted tasks checked. Narrow your filters to check a smaller set."
									: "Try another title, project or kind."
							}
							onClear={() => onFiltersChange({})}
						/>
					) : (
						<ListEmpty
							title={done ? "No finished tasks yet" : "No tasks yet"}
							description={
								done
									? "Tasks appear here once they are completed or cancelled."
									: "Ask an agent in a workspace chat to plan work. Accepted tasks appear here."
							}
						/>
					)
				}
			>
				<WorkTable
					items={items}
					principalNames={principalNames}
					planned={!done}
					capabilityLinks={capabilityLinks}
				/>
				<PageToolbar appearance="inline">
					<Text tone="secondary" aria-live="polite">
						{summary}
						{cappedResults ? " among the first 500 accepted tasks checked" : ""}
					</Text>
					{pages.hasNextPage && !pages.isFetchNextPageError ? (
						<Button
							variant="outline"
							onClick={() => void pages.fetchNextPage()}
							disabled={pages.isFetchingNextPage}
							loading={pages.isFetchingNextPage}
						>
							Show more
						</Button>
					) : null}
				</PageToolbar>
			</ListState>
		</ListLayout>
	);
}
