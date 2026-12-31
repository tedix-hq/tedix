import { germanCopy } from "@/shared/os-copy-de";
import { DecisionToolbarSlots } from "./decision-toolbar-slots";
import { UnsavedAnswerList } from "./unsaved-answer-list";
import { WorkGroupSelect } from "./work-group-select";
import { Button } from "./kumo/button";
import { PopoverRoot, PopoverTrigger, PopoverContent } from "./kumo/popover";
import { decisionText } from "@/shared/os-copy-decisions";
import { lazy, type ReactNode, Suspense, useState } from "react";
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
import { useNow } from "@/lib/use-now";
import { relativeTime } from "@/lib/time";
import {
	APPROVALS_VIEWS,
	NEEDS_YOU_TYPES,
	type ApprovalsView,
	type NeedsYouType,
	type WorkHomeSearch,
	workHref,
	workTitleFilter,
} from "@/lib/work-home-search";
import {
	APPROVALS_VIEW_LABELS,
	compareNeedsYouByBlockedWork,
	needsYouPriority,
	NEEDS_YOU_LABELS,
	SORT_LABELS,
	TYPE_LABELS,
	type useNeedsYouList,
} from "./use-needs-you-list";
import { WorkRoleApp } from "./work-role-app";
import { useNeedsYouBulkReview } from "./needs-you-bulk-review";

export { useNeedsYouList } from "./use-needs-you-list";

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

// Decisions are most rows, so they carry the quiet pill; colour marks the
// types that are rarer and need a different kind of answer.
const TYPE_BADGE: Record<NeedsYouType, BadgeVariant> = {
	decisions: "secondary",
	approvals: "warning",
	questions: "info",
	proposed: "secondary",
};

function NeedsYouTable({
	list,
	sort,
}: {
	list: ReturnType<typeof useNeedsYouList>;
	sort: keyof typeof SORT_LABELS;
}) {
	const ordered =
		sort === "blocked"
			? list.rows.toSorted(compareNeedsYouByBlockedWork)
			: list.rows;
	const now = new Date(useNow(ordered.length > 0, 60000));
	const rows = ordered.map((row) => needsYouPriority(row, now));
	const bulkReview = useNeedsYouBulkReview(list.rows);
	if (sort === "priority")
		rows.sort(
			(a, b) =>
				a.rank - b.rank ||
				compareNeedsYouByBlockedWork(a.row, b.row) ||
				a.deadline - b.deadline,
		);
	const firstCount =
		sort === "priority"
			? Math.min(3, rows.filter((item) => item.priority).length)
			: 0;
	return (
		<div className="relative grid min-w-0 gap-2">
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
							list.scoped
								? germanCopy(
										"No matching work needs you",
										"Keine passenden Anfragen",
									)
								: germanCopy("Nothing needs you", "Nichts wartet auf dich")
						}
						description={
							list.scoped
								? germanCopy(
										"Try another title, project or work group.",
										"Versuche es mit einem anderen Titel, Projekt oder einer anderen Aufgabengruppe.",
									)
								: germanCopy(
										"Decisions, approvals, questions and proposed work appear here when someone asks you. Open Accepted to see which tasks are running.",
										"Hier findest du Entscheidungen, Freigaben, Fragen und vorgeschlagene Aufgaben, die auf dich warten. Unter „Angenommen“ siehst du, welche Aufgaben gerade laufen.",
									)
						}
					/>
				}
			>
				<Table
					scrollLabel={germanCopy("Needs you", "Wartet auf dich")}
					mobileLayout="stacked"
				>
					<TableHeader>
						<TableRow>
							<TableHead>{germanCopy("What", "Was")}</TableHead>
							<TableHead>{germanCopy("Type", "Typ")}</TableHead>
							<TableHead>
								{germanCopy("Waiting since", "Wartet seit")}
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map(({ row, canWait, reason }, index) => {
							const label = row.handoff
								? germanCopy("Handoff", "Übergabe")
								: TYPE_LABELS[row.type];
							const group =
								sort !== "priority"
									? null
									: canWait
										? germanCopy("Can wait", "Kann warten")
										: index < firstCount
											? germanCopy("Check first", "Zuerst prüfen")
											: germanCopy("Other requests", "Weitere Anfragen");
							const start =
								group &&
								(index === 0
									? firstCount > 0 || canWait
									: index === firstCount ||
										(canWait && !rows[index - 1]?.canWait));
							return (
								<TableRow key={row.key}>
									<TableCell className="whitespace-normal">
										{/* One block child: a stacked cell is a flex row. */}
										<div className="min-w-0 w-full">
											{start ? (
												<h3 className="mb-2 font-semibold">{group}</h3>
											) : null}
											<div className="mb-1 flex items-center gap-2 text-kumo-subtle type-tedix-label">
												{reason ? (
													<Badge variant="warning">{reason}</Badge>
												) : null}
												<span className="sm:hidden">{label}</span>
												{row.at ? (
													<time className="ms-auto sm:hidden" dateTime={row.at}>
														{relativeTime(row.at, now)}
													</time>
												) : null}
											</div>
											<div className="flex items-start gap-2">
												{canWait && bulkReview.checkbox(row)}
												<Link
													variant="record"
													href={row.href}
													className="min-w-0 wrap-break-word"
												>
													{row.title}
												</Link>
											</div>
											{row.proposalSummary ? (
												<Text as="p" role="caption" tone="secondary">
													{row.proposalSummary}
												</Text>
											) : null}
											{row.detail ? (
												<Text as="p" role="caption" tone="secondary">
													{row.detail}
												</Text>
											) : null}
											{row.blockedWorkItems ? (
												<div className="mt-1">
													<Text as="p" role="caption" tone="secondary">
														{germanCopy(
															`Blocks ${row.blockedWorkItems.length} Work ${row.blockedWorkItems.length === 1 ? "Item" : "Items"}`,
															`Blockiert ${row.blockedWorkItems.length} ${row.blockedWorkItems.length === 1 ? "Aufgabe" : "Aufgaben"}`,
														)}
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
									<TableCell
										className="max-sm:hidden!"
										label={germanCopy("Type", "Typ")}
									>
										<Badge variant={TYPE_BADGE[row.type]}>{label}</Badge>
									</TableCell>
									<TableCell
										className="tabular-nums max-sm:hidden!"
										label={germanCopy("Waiting since", "Wartet seit")}
									>
										{row.at ? (
											<time dateTime={row.at}>{relativeTime(row.at)}</time>
										) : null}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</ListState>
			{bulkReview.controls}
		</div>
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
	// Proposed work keeps its own project filter, with accept and decline.
	const triage =
		type === "proposed" && !search.group && !workTitleFilter(search.q);
	const scopedList =
		list.scoped && !triage
			? {
					...list,
					rows: type ? list.rows.filter((row) => row.type === type) : list.rows,
				}
			: undefined;
	const elsewhere = list.rows.filter((row) =>
		/^(chat-approval|rule):/.test(row.key),
	);
	const [sort, setSort] = useState<keyof typeof SORT_LABELS>("priority");
	const count = (value: number, more = false) =>
		list.ready ? ` ${value}${more ? "+" : ""}` : "";
	const types: Record<NeedsYouType | "all", string> = {
		all: decisionText(germanCopy("Everything", "Alles")),
		...(Object.fromEntries(
			NEEDS_YOU_TYPES.map((value) => [
				value,
				type === "decisions"
					? decisionText(NEEDS_YOU_LABELS[value])
					: `${NEEDS_YOU_LABELS[value]}${count(list.counts[value], value === "proposed" && list.moreProposed)}`,
			]),
		) as Record<NeedsYouType, string>),
	};
	const approvalsViews: Record<ApprovalsView, string> = {
		...APPROVALS_VIEW_LABELS,
		waiting: `Waiting${count(list.counts.approvals)}`,
	};
	const [searchSlot, setSearchSlot] = useState<HTMLDivElement | null>(null);
	const [filterSlot, setFilterSlot] = useState<HTMLDivElement | null>(null);
	const typeSelect = (
		<Select
			value={type ?? "all"}
			items={types}
			onValueChange={(value) =>
				navigate({
					tab: "needs-you",
					...(search.group ? { group: search.group } : {}),
					...(search.q ? { q: search.q } : {}),
					...(search.project ? { project: search.project } : {}),
					...(!value || value === "all" ? {} : { type: value as NeedsYouType }),
				})
			}
		>
			<SelectTrigger
				aria-label={decisionText(germanCopy("Show", "Anzeigen"))}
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
	);
	if (type === "decisions" && !scopedList)
		return (
			<DecisionToolbarSlots.Provider
				value={{ search: searchSlot, filters: filterSlot }}
			>
				<ListLayout
					filters={
						<div className="flex w-full min-w-0 items-center gap-2">
							<div className="min-w-0 overflow-x-auto">{toolbarLead}</div>
							<div
								ref={setSearchSlot}
								className="ms-auto w-32 shrink-0 sm:w-36"
							/>
							<PopoverRoot>
								<PopoverTrigger render={<Button variant="outline" />}>
									{decisionText("Filter")}
								</PopoverTrigger>
								<PopoverContent align="end" className="grid w-64 gap-2 p-3">
									{typeSelect}
									<WorkGroupSelect
										value={search.group}
										onChange={(group) => navigate({ ...search, group })}
									/>
									<div className="grid gap-2" ref={setFilterSlot} />
								</PopoverContent>
							</PopoverRoot>
						</div>
					}
				>
					<WorkRoleApp role="deck" />
				</ListLayout>
			</DecisionToolbarSlots.Provider>
		);
	return (
		<ListLayout
			toolbarProps={{
				className: "grid items-center gap-2 lg:flex lg:flex-wrap",
			}}
			filters={toolbarLead}
			toolbar={
				<>
					{typeSelect}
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
								aria-label={germanCopy(
									"Approvals view",
									"Ansicht für Freigaben",
								)}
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
							<SelectTrigger
								aria-label={germanCopy("Sort", "Sortieren")}
								className="w-full lg:w-40"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="priority">{SORT_LABELS.priority}</SelectItem>
								<SelectItem value="recent">{SORT_LABELS.recent}</SelectItem>
								<SelectItem value="blocked">{SORT_LABELS.blocked}</SelectItem>
							</SelectContent>
						</Select>
					) : null}
				</>
			}
		>
			<UnsavedAnswerList
				isOpen={(id) =>
					!list.ready ||
					list.scoped ||
					list.rows.some(
						(row) =>
							row.key ===
							(id.includes(":")
								? id.replace(/^work-approval:/, "proposal:")
								: `request:${id}`),
					)
				}
			/>
			{scopedList ? (
				<NeedsYouTable list={scopedList} sort={sort} />
			) : type === "approvals" ? (
				<Suspense fallback={<ListSkeleton rows={4} />}>
					{/* These are decided in their chat or the Inbox, not here. */}
					{!search.approvals && elsewhere.length ? (
						<NeedsYouTable list={{ ...list, rows: elsewhere }} sort={sort} />
					) : null}
					<WorkApprovalsPage
						focusProposalId={search.proposal}
						focusApprovalId={search.approval}
						onFocusResolved={() => navigate({ ...search, approval: undefined })}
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
				<>
					{/* "Nothing needs you" would be wrong while projects hold proposals. */}
					{list.rows.length || !list.ready || !list.unlistedProposed ? (
						<NeedsYouTable list={list} sort={sort} />
					) : null}
					{list.ready && list.unlistedProposed > 0 ? (
						<Text tone="secondary">
							{list.unlistedProposed} more proposed{" "}
							{list.unlistedProposed === 1 ? "task is" : "tasks are"} not listed
							here.{" "}
							<Link href={workHref({ tab: "needs-you", type: "proposed" })}>
								{germanCopy(
									"Review proposed work by project",
									"Vorgeschlagene Aufgaben nach Projekt prüfen",
								)}
							</Link>
						</Text>
					) : null}
				</>
			)}
		</ListLayout>
	);
}
