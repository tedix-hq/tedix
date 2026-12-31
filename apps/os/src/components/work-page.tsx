import { germanCopy } from "@/shared/os-copy-de";
import { Plus } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { useMediaQuery } from "@/lib/use-media-query";
import { decisionText } from "@/shared/os-copy-decisions";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { workItemPagesQueryOptions } from "@/lib/query-options/work";
import { WorkInsightWatch } from "./work-insight-watch";
import { rememberWorkQueue } from "@/lib/work-queue-return";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	type PlannedView,
	PLANNED_WORK_ENTRY,
	plannedWorkListInput,
	WORK_TABS,
	workTitleFilter,
	type WorkHomeSearch,
	type WorkTab,
} from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";
import { ConfiguredApp } from "./configured-app";
import { useInstalledApp } from "@/lib/use-work-apps";
import { useInProgress, WorkInProgress } from "./work-in-progress";
import { ActivityOwnerOverview } from "./activity-owner-overview";
import { FeedBesideNeedsYou } from "./focus-feed-filters";
import { WorkGraphHealth } from "./work-graph-health";
import { WorkRoleApp } from "./work-role-app";
import { WorkContinuityPanel } from "./work-continuity-panel";
import { RecentlyFinishedWork } from "./recently-finished-work";
import { WorkRightNow, WorkBlockers } from "./work-right-now";
import { WorkViewControls } from "./work-view-controls";
import { WorkQueueBack } from "./work-queue-back";
import { useNeedsYouList, WorkNeedsYou } from "./work-needs-you";

const WorkItemsView = lazy(() =>
	import("./work-items-view").then((m) => ({ default: m.WorkItemsView })),
);
const OrganizationPortfolioApp = lazy(() =>
	import("./organization-portfolio-app").then((m) => ({
		default: m.OrganizationPortfolioApp,
	})),
);
const WorkApprovalsPage = lazy(() =>
	import("./work-approvals").then((m) => ({ default: m.WorkApprovalsPage })),
);
const WorkCasesPage = lazy(() =>
	import("./work-cases-list").then((m) => ({ default: m.WorkCasesPage })),
);

const WorkInsights = lazy(() =>
	import("./work-insights").then((m) => ({ default: m.WorkInsights })),
);
const NewTaskDialog = lazy(() =>
	import("./new-task-dialog").then((m) => ({ default: m.NewTaskDialog })),
);
const TaskImportDialog = lazy(() =>
	import("./task-import-dialog").then((m) => ({
		default: m.TaskImportDialog,
	})),
);
const PHONE = "(max-width: 639px)";
const TAB_LABELS: Record<WorkTab, string> = {
	get insights() {
		return germanCopy("Insights", "Einblicke");
	},
	get overview() {
		return germanCopy("Overview", "Übersicht");
	},
	get updates() {
		return germanCopy("Updates", "Aktualisierungen");
	},
	get "needs-you"() {
		return germanCopy("Needs you", "Wartet auf dich");
	},
	get "in-progress"() {
		return germanCopy("Accepted", "Angenommen");
	},
	get planned() {
		return germanCopy("Planned", "Geplant");
	},
	get done() {
		return germanCopy("Done", "Erledigt");
	},
};
const PLANNED_LABELS: Record<PlannedView | "work", string> = {
	get work() {
		return germanCopy("Tasks", "Aufgaben");
	},
	get projects() {
		return germanCopy("Projects", "Projekte");
	},
	get goals() {
		return OS_COPY.work.objectives;
	},
	get groups() {
		return germanCopy("Work groups", "Aufgabengruppen");
	},
};

function plannedViewSelect(
	search: WorkHomeSearch,
	navigate: (search: WorkHomeSearch) => void,
) {
	return (
		<Select
			value={search.plan ?? "work"}
			items={PLANNED_LABELS}
			onValueChange={(value) =>
				navigate({
					...search,
					tab: "planned",
					plan: !value || value === "work" ? undefined : (value as PlannedView),
				})
			}
		>
			<SelectTrigger
				aria-label={germanCopy("Planned view", "Ansicht geplanter Aufgaben")}
				className="w-full sm:w-40"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{(["work", "projects", "goals", "groups"] as const).map((value) => (
					<SelectItem key={value} value={value}>
						{PLANNED_LABELS[value]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

type WorkPageProps = {
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
};

/** On phones an opened approval is its own page, like an opened question. */
export function WorkPage(props: WorkPageProps) {
	const { tab, type, approvals, proposal, approval } = props.search;
	const phone = useMediaQuery(PHONE);
	return phone &&
		tab === "needs-you" &&
		type === "approvals" &&
		!approvals &&
		(proposal || approval) ? (
		<OpenedApproval {...props} />
	) : (
		<WorkLists {...props} />
	);
}

function OpenedApproval({ search, navigate }: WorkPageProps) {
	useOsLocale();
	useDocumentTitle("Approval · Needs you");
	return (
		<PageShell
			className="max-sm:gap-4"
			above={<WorkQueueBack />}
			title={germanCopy("Approval", "Freigabe")}
		>
			<Suspense fallback={<ListLoading />}>
				<WorkApprovalsPage
					focusedOnly
					focusProposalId={search.proposal}
					focusApprovalId={search.approval}
					onFocusResolved={() => navigate({ ...search, approval: undefined })}
				/>
			</Suspense>
		</PageShell>
	);
}

function WorkLists({ search, navigate }: WorkPageProps) {
	useOsLocale();
	const queryClient = useQueryClient();
	const [newTask, setNewTask] = useState(false);
	const newTaskButton = useRef<HTMLButtonElement>(null);
	const [importing, setImporting] = useState(false);
	const needsYou = useNeedsYouList(search);
	const tab = search.tab ?? "overview";
	const progress = useInProgress({ ...search, tab });
	const scoped = Boolean(search.group || workTitleFilter(search.q));
	// The organization overview sits below the first screen. Its reads start
	// after the counts and stay on when a filter reads the counts again.
	const countsLoading =
		needsYou.loading ||
		progress.query.isLoading ||
		progress.viewer.isLoading ||
		(progress.running.pending && progress.running.fetching);
	const [showOverview, setShowOverview] = useState(!countsLoading);
	if (!countsLoading && !showOverview) setShowOverview(true);
	const plannedApp = useInstalledApp(
		PLANNED_WORK_ENTRY,
		tab === "planned" && !search.plan,
	);
	// The list draws after the app lookup. Its read and code start with it.
	const startPlannedList =
		tab === "planned" && !search.plan && plannedApp.pending;
	useEffect(() => {
		if (!startPlannedList) return;
		void import("./work-items-view").catch(() => undefined);
		void queryClient.prefetchInfiniteQuery(
			workItemPagesQueryOptions(plannedWorkListInput(search)),
		);
	}, [queryClient, search, startPlannedList]);
	useDocumentTitle(`${TAB_LABELS[tab]} · Work`);
	useEffect(() => {
		rememberWorkQueue({ ...search, tab });
	}, [search, tab]);
	const counts: Partial<Record<WorkTab, string>> = {
		...(needsYou.ready && !needsYou.settling && (scoped || needsYou.total > 0)
			? { "needs-you": `${needsYou.total}${needsYou.more ? "+" : ""}` }
			: {}),
		...(progress.rows && (scoped || progress.rows.length)
			? {
					"in-progress": `${progress.rows.length}${progress.query.data?.truncated ? "+" : ""}`,
				}
			: {}),
	};
	// Page sections use the same underlined tabs as Team and Skills.
	const segments = (
		<KumoTabs
			aria-label={decisionText(germanCopy("Show Work", "Aufgaben anzeigen"))}
			variant="underline"
			value={tab}
			onValueChange={(value) =>
				navigate({
					tab: value as (typeof WORK_TABS)[number],
					group: search.group,
					q: search.q,
					...(search.project ? { project: search.project } : {}),
					...(search.kind ? { kind: search.kind } : {}),
				})
			}
			tabs={WORK_TABS.map((value) => ({
				value,
				label: counts[value] ? (
					<>
						{decisionText(TAB_LABELS[value])}
						<span className="ms-1.5 text-kumo-subtle tabular-nums">
							{counts[value]}
						</span>
					</>
				) : (
					decisionText(TAB_LABELS[value])
				),
			}))}
		/>
	);
	// Queue filters stay in the URL when visiting the organization overview or feed.
	const viewControls = (
		<WorkViewControls search={{ ...search, tab }} navigate={navigate} />
	);
	// The tabs keep one row under the title; each list's controls follow below.
	const lead = viewControls;
	const phone = useMediaQuery(PHONE);
	const showInboxSummary = tab === "needs-you" && search.type !== "decisions";
	const compactInbox = phone && showInboxSummary;
	const summary = (
		<WorkRightNow
			progress={progress}
			needsYou={needsYou}
			search={{ ...search, tab }}
			navigate={navigate}
		/>
	);
	const plannedLead = (
		<div className="flex min-w-0 flex-wrap items-center gap-2">
			{plannedViewSelect(search, navigate)}
			{viewControls}
		</div>
	);
	const map = progress.query.data;
	const showFirstTask =
		tab === "overview" &&
		!progress.scoped &&
		progress.query.isSuccess &&
		!map?.truncated &&
		map?.projects.length === 0 &&
		map.items.length === 0 &&
		progress.rows?.length === 0 &&
		needsYou.ready &&
		!needsYou.partial &&
		!needsYou.failed &&
		needsYou.total + needsYou.counts.proposed === 0;
	return (
		<PageShell
			className="max-sm:gap-4"
			title={germanCopy("Work", "Aufgaben")}
			description={
				showFirstTask
					? "Create a task here, or ask Tedix to plan one in chat. Track progress and review requests here."
					: undefined
			}
			actions={
				<>
					{showFirstTask ? (
						<Button
							render={<OsRouterLink to="/chat" search={{}} />}
							variant="outline"
						>
							Open chat
						</Button>
					) : null}
					<Button variant="outline" onClick={() => setImporting(true)}>
						{germanCopy("Import tasks", "Aufgaben importieren")}
					</Button>
					<Button
						icon={<Plus aria-hidden size={14} />}
						ref={newTaskButton}
						onClick={() => setNewTask(true)}
						variant="default"
					>
						{germanCopy("New task", "Neue Aufgabe")}
					</Button>
				</>
			}
			tabs={segments}
		>
			{newTask ? (
				<Suspense fallback={null}>
					<NewTaskDialog
						onClose={() => setNewTask(false)}
						projectId={search.project}
						triggerRef={newTaskButton}
					/>
				</Suspense>
			) : null}
			{importing ? (
				<Suspense fallback={null}>
					<TaskImportDialog
						onClose={() => setImporting(false)}
						projectId={search.project}
					/>
				</Suspense>
			) : null}
			{compactInbox ? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="peer w-full">
						{scoped || search.project
							? "Summary and active filters"
							: "Summary and filters"}
					</CollapsibleDefaultTrigger>
					{(needsYou.failed || needsYou.partial) && (
						<Text
							className="block peer-aria-expanded:hidden"
							role="caption"
							tone="warning"
						>
							Some requests could not be read. Open the summary to refresh.
						</Text>
					)}
					<CollapsibleContent keepMounted>
						<div className="grid min-w-0 gap-3 py-2">
							{summary}
							{viewControls}
						</div>
					</CollapsibleContent>
				</Collapsible>
			) : tab === "overview" || showInboxSummary || tab === "in-progress" ? (
				summary
			) : null}
			{tab !== "insights" && <WorkInsightWatch navigate={navigate} />}
			{tab === "insights" ? (
				<ListLayout>
					<Suspense fallback={<ListLoading />}>
						<WorkInsights search={search} navigate={navigate} />
					</Suspense>
				</ListLayout>
			) : tab === "overview" ? (
				<ListLayout>
					<RecentlyFinishedWork
						project={search.project}
						group={search.group}
						q={search.q}
					/>
					<WorkBlockers progress={progress} search={search} />
					{showOverview && (
						<>
							<ActivityOwnerOverview
								projectIds={search.project ? [search.project] : undefined}
							/>
							<WorkGraphHealth />
						</>
					)}
				</ListLayout>
			) : tab === "updates" ? (
				<ListLayout>
					<FeedBesideNeedsYou.Provider value>
						{/* Holds the line below in place while the updates load. */}
						<div className="min-h-[70svh] min-w-0">
							<WorkRoleApp role="feed" />
						</div>
					</FeedBesideNeedsYou.Provider>
					<Text role="caption" tone="secondary">
						Deleted files, new members and settings changes are in the{" "}
						<Link href="/audit">activity log</Link>.
					</Text>
				</ListLayout>
			) : tab === "needs-you" ? (
				<WorkNeedsYou
					list={needsYou}
					search={search}
					navigate={navigate}
					toolbarLead={
						compactInbox || (search.type === "decisions" && !needsYou.scoped)
							? undefined
							: lead
					}
				/>
			) : tab === "in-progress" ? (
				<WorkInProgress
					progress={progress}
					show={search.show}
					onShowAll={() => navigate({ ...search, tab, show: undefined })}
					toolbarLead={lead}
				/>
			) : tab === "planned" ? (
				search.plan === undefined ? (
					<Suspense fallback={<ListLoading />}>
						<ConfiguredApp
							lookup={plannedApp}
							fallback={{
								entry: PLANNED_WORK_ENTRY,
								config: {},
								capabilities: [],
							}}
							failureTitle="Planned work unavailable"
							plannedWork={{
								toolbarLead: plannedLead,
								filters: search,
								sharedFilters: true,
								onFiltersChange: (filters) =>
									navigate({ tab: "planned", ...filters }),
							}}
						/>
						{scoped ? null : <WorkContinuityPanel />}
					</Suspense>
				) : (
					<ListLayout filters={plannedLead}>
						<Suspense fallback={<ListLoading />}>
							{search.plan === "groups" ? (
								<WorkCasesPage
									key={search.project}
									projectId={search.project}
								/>
							) : (
								<OrganizationPortfolioApp lead={search.plan} />
							)}
						</Suspense>
					</ListLayout>
				)
			) : tab === "done" ? (
				<Suspense fallback={<ListLoading />}>
					<WorkItemsView
						done
						sharedFilters
						toolbarLead={lead}
						filters={search}
						onFiltersChange={(filters) => navigate({ tab: "done", ...filters })}
					/>
				</Suspense>
			) : null}
		</PageShell>
	);
}

/** The list's own shape while its code or first read loads. */
function ListLoading() {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label="Loading Work"
			className="grid gap-3"
		>
			<Skeleton className="h-9 w-full max-w-xl" />
			{Array.from({ length: 6 }, (_, index) => (
				<Skeleton key={index} className="h-12 w-full" />
			))}
		</div>
	);
}
