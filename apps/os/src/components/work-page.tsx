import { decisionText } from "@/shared/os-copy-decisions";
import { lazy, Suspense, useEffect } from "react";
import { WorkInsightWatch } from "./work-insight-watch";
import { rememberWorkQueue } from "@/lib/work-queue-return";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SegmentedControl } from "@/components/kumo/segmented-control";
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
import { WorkRoleApp } from "./work-role-app";
import { WorkContinuityPanel } from "./work-continuity-panel";
import { WorkRightNow } from "./work-right-now";
import { WorkViewControls } from "./work-view-controls";
import { useNeedsYouList, WorkNeedsYou } from "./work-needs-you";

const WorkItemsView = lazy(() =>
	import("./work-items-view").then((m) => ({ default: m.WorkItemsView })),
);
const OrganizationPortfolioApp = lazy(() =>
	import("./organization-portfolio-app").then((m) => ({
		default: m.OrganizationPortfolioApp,
	})),
);
const WorkCasesPage = lazy(() =>
	import("./work-cases-list").then((m) => ({ default: m.WorkCasesPage })),
);

const WorkInsights = lazy(() =>
	import("./work-insights").then((m) => ({ default: m.WorkInsights })),
);
const TAB_LABELS: Record<WorkTab, string> = {
	insights: "Insights",
	overview: "Overview",
	updates: "Updates",
	"needs-you": "Needs you",
	"in-progress": "In progress",
	planned: "Planned",
	done: "Done",
};
const PLANNED_LABELS: Record<PlannedView | "work", string> = {
	work: "All work",
	projects: "Projects",
	get goals() {
		return OS_COPY.work.objectives;
	},
	groups: "Work groups",
};

/** Which tab a bare /work opens: Needs you when anything waits for you. */
function defaultWorkTab(needsYou: {
	ready: boolean;
	failed: boolean;
	total: number;
}): WorkTab | undefined {
	if (needsYou.failed) return "in-progress";
	if (!needsYou.ready) return undefined;
	return needsYou.total > 0 ? "needs-you" : "in-progress";
}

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
			<SelectTrigger aria-label="Planned view" className="w-full sm:w-40">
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

export function WorkPage({
	search,
	navigate,
}: {
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
}) {
	useOsLocale();
	const needsYou = useNeedsYouList(search);
	const tab = search.tab ?? defaultWorkTab(needsYou);
	const progress = useInProgress({ ...search, tab });
	const scoped = Boolean(search.group || workTitleFilter(search.q));
	const plannedApp = useInstalledApp(
		PLANNED_WORK_ENTRY,
		tab === "planned" && !search.plan,
	);
	useDocumentTitle(tab ? `${TAB_LABELS[tab]} · Work` : "Work");
	useEffect(() => {
		if (tab) rememberWorkQueue({ ...search, tab });
	}, [search, tab]);
	const counts: Partial<Record<WorkTab, string>> = {
		...(needsYou.ready && (scoped || needsYou.total > 0)
			? { "needs-you": `${needsYou.total}${needsYou.more ? "+" : ""}` }
			: {}),
		...(progress.rows && (scoped || progress.rows.length)
			? {
					"in-progress": `${progress.rows.length}${progress.query.data?.truncated ? "+" : ""}`,
				}
			: {}),
	};
	const segments = (
		<SegmentedControl
			ariaLabel={decisionText("Show Work")}
			className="max-sm:w-full max-sm:flex-wrap max-sm:overflow-x-visible max-sm:[scrollbar-gutter:auto] lg:shrink-0"
			value={tab ?? "needs-you"}
			onValueChange={(value) =>
				navigate({
					tab: value,
					group: search.group,
					q: search.q,
					...(search.project ? { project: search.project } : {}),
					...(search.kind ? { kind: search.kind } : {}),
				})
			}
			options={WORK_TABS.map((value) => ({
				value,
				label: counts[value] ? (
					<>
						{decisionText(TAB_LABELS[value])}{" "}
						<span className="text-kumo-subtle tabular-nums">
							{counts[value]}
						</span>
					</>
				) : (
					decisionText(TAB_LABELS[value])
				),
				ariaLabel: counts[value]
					? `${decisionText(TAB_LABELS[value])}, ${counts[value]}`
					: decisionText(TAB_LABELS[value]),
			}))}
		/>
	);
	// Queue filters stay in the URL when visiting the organization overview or feed.
	const viewControls = (
		<WorkViewControls search={{ ...search, tab }} navigate={navigate} />
	);
	const lead = (
		<div className="flex min-w-0 flex-wrap items-center gap-2">
			{segments}
			{viewControls}
		</div>
	);
	const plannedLead = (
		<div className="flex min-w-0 flex-wrap items-center gap-2">
			{segments}
			{plannedViewSelect(search, navigate)}
			{viewControls}
		</div>
	);
	return (
		<PageShell width="full" className="max-sm:gap-4" title="Work">
			{(tab === undefined ||
				tab === "overview" ||
				(tab === "needs-you" && search.type !== "decisions") ||
				tab === "in-progress") && (
				<WorkRightNow
					progress={progress}
					needsYou={needsYou}
					search={{ ...search, tab }}
					navigate={navigate}
				/>
			)}
			{tab !== "insights" && <WorkInsightWatch navigate={navigate} />}
			{tab === "insights" ? (
				<ListLayout filters={segments}>
					<Suspense fallback={<ListLoading />}>
						<WorkInsights search={search} navigate={navigate} />
					</Suspense>
				</ListLayout>
			) : tab === "overview" || tab === "updates" ? (
				<ListLayout filters={segments}>
					{tab === "overview" ? (
						<div className="mx-auto w-full max-w-[44rem]">
							<ActivityOwnerOverview
								projectIds={search.project ? [search.project] : undefined}
							/>
						</div>
					) : (
						<WorkRoleApp role="feed" />
					)}
				</ListLayout>
			) : tab === "needs-you" ? (
				<WorkNeedsYou
					list={needsYou}
					search={search}
					navigate={navigate}
					toolbarLead={
						search.type === "decisions" && !needsYou.scoped ? segments : lead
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
			) : (
				<ListLoading />
			)}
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
