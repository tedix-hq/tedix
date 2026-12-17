import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { WorkItemDispositionSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { MagnifyingGlass } from "@phosphor-icons/react";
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
import {
	MoreFilters,
	readinessSummary,
	TitleSearch,
	TriageLink,
	triageCount,
	WorkProjectKindFilters,
} from "@/components/work-items-filters";
import { WorkTable } from "@/components/work-items-table";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import { ListEmpty, ListState } from "@/components/list-state";
import {
	workItemPagesQueryOptions,
	workTriageQueryOptions,
} from "@/lib/query-options/work";
import { workListScopeFilters, workTitleFilter } from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";

const due = (item: WorkItemRow) => item.deadline || item.dueDate;

/** Urgent first; within one priority the nearest due date, undated last. */
function sortWorkItems<T extends WorkItemRow>(items: readonly T[]): T[] {
	return [...items].sort(
		(a, b) =>
			PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority) ||
			Number(!due(a)) - Number(!due(b)) ||
			(due(a) ?? "").localeCompare(due(b) ?? "") ||
			b.createdAt.localeCompare(a.createdAt),
	);
}

/**
 * What the list asks the server for. Without a status filter it leaves out
 * proposed Work Items: they wait in Needs you until someone accepts them.
 */
function allWorkQuery(filters: WorkItemsFilters) {
	return {
		...workListScopeFilters(filters),
		...(filters.status === undefined
			? { excludeDisposition: "proposed" as const }
			: {}),
		...(filters.status && filters.status !== "open"
			? { disposition: filters.status }
			: {}),
		...(filters.kind ? { workKind: filters.kind } : {}),
		executor: filters.executor,
		...(filters.readiness ? { readiness: filters.readiness } : {}),
		...(filters.waitingFor ? { waitingFor: filters.waitingFor } : {}),
		...(workTitleFilter(filters.q)
			? { titleContains: workTitleFilter(filters.q) }
			: {}),
		...(filters.priority ? { priority: filters.priority } : {}),
		...(filters.owner ? { accountableOwnerId: filters.owner } : {}),
	};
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
 * The Work list as an operational table: accepted, completed and cancelled
 * Work Items with title, status, owner and executor, project, last update and
 * run cost, filtered in the URL. Proposed ones wait in Needs you unless the
 * status filter asks for them. With `done` it keeps finished Work Items,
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
	const filters = done
		? {
				...requested,
				waitingFor: undefined,
				status:
					requested.status === "cancelled"
						? ("cancelled" as const)
						: ("completed" as const),
			}
		: requested;
	const pages = useInfiniteQuery(
		workItemPagesQueryOptions({
			...allWorkQuery(filters),
			includeCost: true,
			...(done ? {} : { includeReadiness: true, includeWaitingFor: true }),
		}),
	);
	const readinessCounts = done
		? undefined
		: pages.data?.pages[0]?.readinessCounts;
	const showTriage =
		!done &&
		!filters.status &&
		!filters.group &&
		!filters.goal &&
		!workTitleFilter(filters.q);
	const triage = useQuery({
		...workTriageQueryOptions(filters.project),
		enabled: showTriage,
	});
	const inTriage = showTriage ? triageCount(triage.data, filters.project) : 0;
	const loaded = useMemo(
		() => (pages.data?.pages ?? []).flatMap((page) => page.data),
		[pages.data],
	);
	const items = useMemo(
		() => (done ? loaded : sortWorkItems(loaded)),
		[done, loaded],
	);
	const principalNames = useWorkPrincipalNames(loaded[0]?.orgId);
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
			q: filters.q,
			priority: filters.priority,
			owner: filters.owner,
			...next,
		});
	const owners = useMemo(() => {
		const ids = new Set(loaded.map((item) => item.accountableOwnerId));
		if (filters.owner) ids.add(filters.owner);
		const byId = new Map<string, string>();
		for (const item of loaded)
			if (item.accountableOwnerId)
				byId.set(
					item.accountableOwnerId,
					workOwnerName(
						item.accountableOwnerType,
						item.accountableOwnerId,
						principalNames,
					),
				);
		return Object.fromEntries(
			[...ids]
				.filter((owner): owner is string => Boolean(owner))
				.map((owner) => [
					owner,
					byId.get(owner) ?? workOwnerName(null, owner, principalNames),
				]),
		);
	}, [loaded, filters.owner, principalNames]);
	const statuses = done ? DONE_STATUSES : WorkItemDispositionSchema.options;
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
		filters.waitingFor,
	);
	const summary = [
		pages.hasNextPage
			? `Showing ${items.length} of ${total}`
			: `${total} ${total === 1 ? "Work Item" : "Work Items"}`,
		readinessCounts ? readinessSummary(readinessCounts) : null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<ListLayout
			toolbarProps={{
				"aria-label": "Work filters",
				className: "flex flex-wrap items-center justify-between gap-2",
			}}
			filters={toolbarLead}
			toolbar={
				<div className="grid w-full grid-cols-2 items-center gap-2 lg:ms-auto lg:flex lg:w-auto">
					{sharedFilters ? null : (
						<div className="col-span-2 min-w-0 lg:w-52">
							<TitleSearch value={filters.q} onChange={(q) => change({ q })} />
						</div>
					)}
					<WorkProjectKindFilters
						project={filters.project}
						kind={filters.kind}
						onChange={(next) => change(next)}
					/>
					<MoreFilters
						filters={filters}
						done={done}
						statuses={statuses}
						owners={owners}
						sharedFilters={sharedFilters}
						change={change}
					/>
				</div>
			}
		>
			<ListState
				query={{
					...pages,
					refetch: pages.isFetchNextPageError
						? pages.fetchNextPage
						: pages.refetch,
				}}
				label="Work Items"
				rows={8}
				rowClassName="h-12"
				isEmpty={!items.length}
				empty={
					filtered ? (
						<ListEmpty
							icon={<MagnifyingGlass size={20} />}
							title={OS_COPY.work.noMatch}
							description="Try another title, project or kind."
							action={
								<Button variant="outline" onClick={() => onFiltersChange({})}>
									Clear filters
								</Button>
							}
						/>
					) : (
						<ListEmpty
							title={done ? "No finished Work Items yet" : "No Work Items yet"}
							description={
								done
									? "Work Items appear here once they are completed or cancelled."
									: "Ask an agent in a workspace chat to plan work. Accepted Work Items appear here."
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
						{inTriage ? " · " : ""}
						{inTriage ? (
							<TriageLink count={inTriage} project={filters.project} />
						) : null}
					</Text>
					{filters.goal ? (
						<Button
							variant="ghost"
							size="sm"
							onClick={() => change({ goal: undefined })}
						>
							Clear goal filter
						</Button>
					) : null}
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
