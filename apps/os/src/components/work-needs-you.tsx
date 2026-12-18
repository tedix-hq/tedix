import { useQueries, useQuery } from "@tanstack/react-query";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-projection";
import { lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { ListLayout } from "@/components/kumo/page-shell";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { ListEmpty, ListState } from "@/components/list-state";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import {
	workItemListQueryOptions,
	workTriageQueryOptions,
} from "@/lib/query-options/work";
import { relativeTime } from "@/lib/time";
import { useDeckCount } from "@/lib/use-deck-count";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { defaultWorkApps, useWorkApps } from "@/lib/use-work-apps";
import { plainAskerName } from "@/lib/plain-decision-text";
import { interactionSubject } from "@/lib/work-interaction-display";
import {
	APPROVALS_VIEWS,
	NEEDS_YOU_TYPES,
	type ApprovalsView,
	workHref,
	type NeedsYouType,
	type WorkHomeSearch,
	workGroupScopeFilters,
	workTitleFilter,
} from "@/lib/work-home-search";
import { WorkRoleApp } from "./work-role-app";

const WorkApprovalsPage = lazy(() =>
	import("./work-approvals").then((m) => ({
		default: m.WorkApprovalsPage,
	})),
);
const WorkInteractionsPage = lazy(() =>
	import("./work-interactions-pages").then((m) => ({
		default: m.WorkInteractionsPage,
	})),
);
const WorkTriageView = lazy(() =>
	import("./work-triage-view").then((m) => ({ default: m.WorkTriageView })),
);

const NEEDS_YOU_LABELS: Record<NeedsYouType, string> = {
	decisions: "Decisions",
	approvals: "Approvals",
	questions: "Questions",
	proposed: "Proposed work",
};
/** One row is one thing, so its type badge is singular. */
const TYPE_LABELS: Record<NeedsYouType, string> = {
	decisions: "Decision",
	approvals: "Approval",
	questions: "Question",
	proposed: "Proposed",
};
const TYPE_BADGE: Record<NeedsYouType, BadgeVariant> = {
	decisions: "primary",
	approvals: "warning",
	questions: "info",
	proposed: "secondary",
};

type NeedsYouRow = {
	key: string;
	type: NeedsYouType;
	title: string;
	detail: string | null;
	at: string | null;
	href: string;
	blockedWorkItems?: { id: string; title: string }[];
};

const APPROVALS_VIEW_LABELS: Record<ApprovalsView, string> = {
	waiting: "Waiting",
	auto: "Automatic rules",
	history: "History",
};

const SORT_LABELS = { recent: "Most recent", blocked: "Most Work blocked" };

function needsYouSortTime(at: NeedsYouRow["at"]): number {
	const time = Date.parse(at ?? "");
	// Keep undated rows ahead of even the latest valid date.
	return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

/**
 * Everything that waits for the signed-in person, as one list: the Decisions
 * queue (decisions, approvals and questions, the same cards and count as the
 * sidebar badge) plus proposed work for those who may accept it.
 */
export function useNeedsYouList(search: WorkHomeSearch = {}) {
	const { apps, pending, failed, truncated, retry: retryApps } = useWorkApps();
	const installed = apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(
		installed
			? installed.manifest.config
			: !pending && !failed && !truncated
				? defaultWorkApps.deck.config
				: undefined,
	);
	const queue = useDeckCount(config.success ? config.data : undefined);
	const role = useOsOperationalContext().data?.authority?.role;
	const mayDecideProposed = role === "owner" || role === "admin";
	const title = workTitleFilter(search.q)?.toLowerCase();
	const scoped = Boolean(search.group || title);
	const groupScope = workGroupScopeFilters(search.group);
	const group = useQuery({
		...workMapQueryOptions(12, groupScope),
		enabled: Boolean(search.group),
	});
	const proposed = useQuery({
		...workTriageQueryOptions(),
		enabled: mayDecideProposed && !scoped,
	});
	const scopedProposed = useQuery({
		...workItemListQueryOptions({
			...groupScope,
			disposition: "proposed",
			titleContains: title,
			limit: 100,
		}),
		enabled: mayDecideProposed && scoped,
	});
	const proposedRows = scoped ? scopedProposed.data?.data : proposed.data?.data;
	const proposalsQuery = scoped ? scopedProposed : proposed;
	const projectIds = new Set<string>();
	for (const row of queue.requests) {
		const id = row.workItem?.projectId ?? row.request.projectId;
		if (id) projectIds.add(id);
	}
	for (const row of queue.work) {
		if (row.workItem.projectId) projectIds.add(row.workItem.projectId);
	}
	if (mayDecideProposed) {
		for (const row of proposedRows ?? []) {
			if (row.projectId) projectIds.add(row.projectId);
		}
	}
	const projectNameEntries = useQueries({
		queries: Array.from(projectIds, projectDetailQueryOptions),
		combine: (results) =>
			results.flatMap(({ data }) =>
				data ? [[data.id, data.name] as const] : [],
			),
	});
	const rows = useMemo(() => {
		const list: NeedsYouRow[] = [];
		const projectNames = new Map(projectNameEntries);
		const members = new Set(group.data?.items.map((item) => item.id));
		for (const row of queue.requests) {
			const blockers = search.group
				? row.blockedWorkItems?.filter((item) => members.has(item.id))
				: row.blockedWorkItems;
			const subject = interactionSubject(row.request);
			if (
				search.group &&
				!members.has(row.workItem?.id ?? "") &&
				!blockers?.length &&
				!(
					row.request.caseId &&
					search.group === row.request.caseId &&
					!row.request.workItemId
				)
			)
				continue;
			if (
				title &&
				!subject.toLowerCase().includes(title) &&
				!row.workItem?.title.toLowerCase().includes(title) &&
				!blockers?.some((item) => item.title.toLowerCase().includes(title))
			)
				continue;
			const kind = deckInteractionKind(row.request.kind, row.request.metadata);
			const projectId = row.workItem?.projectId ?? row.request.projectId;
			const project = projectId ? projectNames.get(projectId) : undefined;
			list.push({
				key: `request:${row.request.id}`,
				// An approval-kind request opens in the Decisions deck, not on the
				// Approvals tab (runtime approvals, Work-start proposals), so it is
				// counted where it can be found.
				type: kind === "question" ? "questions" : "decisions",
				title: subject,
				// The project says what it is about; who asked only when there is none.
				detail: project ?? (row.askedBy ? plainAskerName(row.askedBy) : null),
				at: row.request.requestedAt,
				href: `/work/interactions/${row.request.id}`,
				blockedWorkItems: blockers?.length ? blockers : undefined,
			});
		}
		for (const row of queue.work) {
			if (search.group && !members.has(row.workItem.id)) continue;
			if (title && !row.workItem.title.toLowerCase().includes(title)) continue;
			list.push({
				key: `proposal:${row.proposal.id}`,
				type: "approvals",
				title: `Start “${row.workItem.title}”`,
				detail: row.workItem.projectId
					? (projectNames.get(row.workItem.projectId) ?? null)
					: null,
				at: row.proposal.requestedAt,
				href: workHref({
					tab: "needs-you",
					type: "approvals",
					proposal: row.proposal.id,
				}),
			});
		}
		for (const row of queue.approvals.data?.data ?? []) {
			if (
				search.group ||
				(title && !row.description.toLowerCase().includes(title))
			)
				continue;
			list.push({
				key: `approval:${row.id}`,
				type: "approvals",
				title: row.description,
				detail: null,
				at: row.createdAt,
				href: workHref({
					tab: "needs-you",
					type: "approvals",
					approval: row.id,
				}),
			});
		}
		if (!scoped && queue.factoryCount > 0)
			list.push({
				key: "factory-cards",
				type: "decisions",
				title: `${queue.factoryCount} ${queue.factoryCount === 1 ? "result" : "results"} from scheduled work to review`,
				detail: null,
				at: null,
				href: workHref({ tab: "needs-you", type: "decisions" }),
			});
		if (mayDecideProposed)
			for (const item of proposedRows ?? []) {
				const snoozedUntil = item.metadata?.triageSnoozedUntil;
				if (
					scoped &&
					typeof snoozedUntil === "string" &&
					Date.parse(snoozedUntil) > Date.now()
				)
					continue;
				list.push({
					key: `proposed:${item.id}`,
					type: "proposed",
					title: item.title,
					detail: item.projectId
						? (projectNames.get(item.projectId) ?? null)
						: null,
					at: item.createdAt,
					href: `/work/items/${item.id}`,
				});
			}
		return list.sort((a, b) => {
			const byTime = needsYouSortTime(b.at) - needsYouSortTime(a.at);
			if (byTime !== 0) return byTime;
			if (a.key < b.key) return -1;
			if (a.key > b.key) return 1;
			return 0;
		});
	}, [
		queue.requests,
		queue.work,
		queue.approvals.data,
		queue.factoryCount,
		proposedRows,
		group.data,
		search.group,
		title,
		scoped,
		mayDecideProposed,
		projectNameEntries,
	]);
	// Without a project the queue lists unfiled proposals; every queue counts.
	const proposedTotal = scoped
		? rows.filter((row) => row.type === "proposed").length
		: mayDecideProposed && proposed.data
			? proposed.data.queues.reduce((sum, row) => sum + row.count, 0)
			: 0;
	const counts: Record<NeedsYouType, number> = {
		decisions: 0,
		approvals: 0,
		questions: 0,
		proposed: proposedTotal,
	};
	for (const row of rows)
		if (row.type !== "proposed")
			counts[row.type] += row.key === "factory-cards" ? queue.factoryCount : 1;
	const total =
		counts.decisions + counts.approvals + counts.questions + counts.proposed;
	return {
		rows,
		counts,
		total,
		scoped,
		more:
			queue.more ||
			(Boolean(search.group) && group.data?.truncated === true) ||
			(scoped &&
				mayDecideProposed &&
				scopedProposed.data?.pagination.hasMore === true),
		ready:
			config.success &&
			!queue.queuePending &&
			(!search.group || !group.isPending) &&
			(!mayDecideProposed || !proposalsQuery.isPending),
		failed:
			(!pending && !config.success) ||
			queue.queueFailed ||
			(Boolean(search.group) && group.isError) ||
			(mayDecideProposed && proposalsQuery.isError),
		retry: () => {
			if (config.success) void queue.refetch();
			else retryApps();
			if (search.group) void group.refetch();
			if (mayDecideProposed) void proposalsQuery.refetch();
		},
	};
}

function NeedsYouTable({
	list,
	sort,
}: {
	list: ReturnType<typeof useNeedsYouList>;
	sort: keyof typeof SORT_LABELS;
}) {
	const rows =
		sort === "blocked"
			? list.rows.toSorted(
					(a, b) =>
						(b.blockedWorkItems?.length ?? 0) -
						(a.blockedWorkItems?.length ?? 0),
				)
			: list.rows;
	return (
		<ListState
			query={{
				isPending: !list.ready && !list.failed && !rows.length,
				isError: list.failed,
				error: undefined,
				// A failed first read has nothing to show; a failed refresh keeps its rows.
				data: rows.length || !list.failed ? rows : undefined,
				refetch: list.retry,
			}}
			label="what needs you"
			rows={6}
			rowClassName="h-11"
			isEmpty={!rows.length}
			empty={
				<ListEmpty
					title={
						list.scoped ? "No matching work needs you" : "Nothing needs you"
					}
					description={
						list.scoped
							? "Try another title or work group."
							: "Decisions, approvals, questions and proposed work appear here when someone asks you. Check In progress to see what is moving."
					}
				/>
			}
		>
			<Table scrollLabel="Needs you" mobileLayout="stacked">
				<TableHeader>
					<TableRow>
						<TableHead>What</TableHead>
						<TableHead>Type</TableHead>
						<TableHead>Waiting since</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => (
						<TableRow key={row.key}>
							<TableCell className="whitespace-normal">
								{/* One block child: a stacked cell is a flex row. */}
								<div className="min-w-0">
									<Link variant="record" href={row.href}>
										{row.title}
									</Link>
									{row.detail ? (
										<Text as="p" role="caption" tone="secondary">
											{row.detail}
										</Text>
									) : null}
									{row.blockedWorkItems ? (
										<div className="mt-1">
											<Text as="p" role="caption" tone="secondary">
												Blocks {row.blockedWorkItems.length} Work{" "}
												{row.blockedWorkItems.length === 1 ? "Item" : "Items"}
											</Text>
											{row.blockedWorkItems.length > 0 ? (
												<ul className="list-disc ps-4 type-tedix-body">
													{row.blockedWorkItems.map((item) => (
														<li key={item.id}>
															<Link href={`/work/items/${item.id}`}>
																{item.title}
															</Link>
														</li>
													))}
												</ul>
											) : null}
										</div>
									) : null}
								</div>
							</TableCell>
							<TableCell label="Type">
								<Badge variant={TYPE_BADGE[row.type]}>
									{TYPE_LABELS[row.type]}
								</Badge>
							</TableCell>
							<TableCell className="tabular-nums" label="Waiting since">
								{row.at ? (
									<time dateTime={row.at}>{relativeTime(row.at)}</time>
								) : null}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</ListState>
	);
}

/** Work → Needs you: one list, narrowed by type to that type's own tools. */
export function WorkNeedsYou({
	list,
	search,
	navigate,
	toolbarLead,
}: {
	list: ReturnType<typeof useNeedsYouList>;
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
	/** The Work page's segmented filter, first in the one toolbar. */
	toolbarLead?: ReactNode;
}) {
	const type = search.type;
	const scopedList = list.scoped
		? {
				...list,
				rows: type ? list.rows.filter((row) => row.type === type) : list.rows,
			}
		: undefined;
	const [sort, setSort] = useState<keyof typeof SORT_LABELS>("recent");
	const count = (value: number, more = false) =>
		list.ready ? ` ${value}${more ? "+" : ""}` : "";
	const types: Record<NeedsYouType | "all", string> = {
		all: `Everything${count(list.total, list.more)}`,
		...(Object.fromEntries(
			NEEDS_YOU_TYPES.map((value) => [
				value,
				`${NEEDS_YOU_LABELS[value]}${count(list.counts[value])}`,
			]),
		) as Record<NeedsYouType, string>),
	};
	const approvalsViews: Record<ApprovalsView, string> = {
		...APPROVALS_VIEW_LABELS,
		waiting: `Waiting${count(list.counts.approvals)}`,
	};
	return (
		<ListLayout
			toolbarProps={{
				className: "grid items-center gap-2 lg:flex lg:flex-wrap",
			}}
			filters={toolbarLead}
			toolbar={
				<>
					<Select
						value={type ?? "all"}
						items={types}
						onValueChange={(value) =>
							navigate({
								tab: "needs-you",
								...(search.group ? { group: search.group } : {}),
								...(search.q ? { q: search.q } : {}),
								...(!value || value === "all"
									? {}
									: { type: value as NeedsYouType }),
							})
						}
					>
						<SelectTrigger
							aria-label="Show"
							className="w-full lg:ms-auto lg:w-44"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Object.entries(types).map(([value, label]) => (
								<SelectItem key={value} value={value}>
									{label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{!scopedList && type === "approvals" ? (
						<Select
							value={search.approvals ?? "waiting"}
							items={approvalsViews}
							onValueChange={(value) => {
								if (!value) return;
								navigate({
									tab: "needs-you",
									type: "approvals",
									...(value === "auto" || value === "history"
										? { approvals: value }
										: {}),
								});
							}}
						>
							<SelectTrigger
								aria-label="Approvals view"
								className="w-full lg:w-48"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{APPROVALS_VIEWS.map((value) => (
									<SelectItem key={value} value={value}>
										{approvalsViews[value]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					) : null}
					{!type ? (
						<Select
							value={sort}
							items={SORT_LABELS}
							onValueChange={(value) => {
								if (value) setSort(value);
							}}
						>
							<SelectTrigger aria-label="Sort" className="w-full lg:w-40">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="recent">{SORT_LABELS.recent}</SelectItem>
								<SelectItem value="blocked">{SORT_LABELS.blocked}</SelectItem>
							</SelectContent>
						</Select>
					) : null}
				</>
			}
		>
			{scopedList ? (
				<NeedsYouTable list={scopedList} sort={sort} />
			) : type === "decisions" ? (
				<WorkRoleApp role="deck" />
			) : type === "approvals" ? (
				<Suspense fallback={<ListSkeleton rows={4} />}>
					<WorkApprovalsPage
						focusProposalId={search.proposal}
						focusApprovalId={search.approval}
						view={search.approvals ?? "waiting"}
						filter={{ tedi: search.tedi, tool: search.tool }}
						onFilterChange={(next) =>
							navigate({
								tab: "needs-you",
								type: "approvals",
								...(next.tedi ? { tedi: next.tedi } : {}),
								...(next.tool ? { tool: next.tool } : {}),
							})
						}
					/>
				</Suspense>
			) : type === "questions" ? (
				<Suspense fallback={<ListSkeleton rows={4} />}>
					<WorkInteractionsPage
						search={{
							view: search.requests ?? "inbox",
							state: search.state ?? "open",
						}}
						onSearchChange={(next) =>
							navigate({
								tab: "needs-you",
								type: "questions",
								...(next.view === "inbox" ? {} : { requests: next.view }),
								...(next.state === "open" ? {} : { state: next.state }),
							})
						}
					/>
				</Suspense>
			) : type === "proposed" ? (
				<Suspense fallback={<ListSkeleton rows={4} />}>
					<WorkTriageView
						project={search.project}
						onProjectChange={(project) =>
							navigate({
								tab: "needs-you",
								type: "proposed",
								...(project ? { project } : {}),
							})
						}
					/>
				</Suspense>
			) : (
				<NeedsYouTable list={list} sort={sort} />
			)}
		</ListLayout>
	);
}
