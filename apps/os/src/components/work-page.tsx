import { lazy, Suspense } from "react";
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
	type WorkHomeSearch,
	type WorkTab,
} from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";
import { ConfiguredApp } from "./configured-app";
import { useInstalledApp } from "@/lib/use-work-apps";
import {
	inProgressHeadline,
	useInProgress,
	WorkInProgress,
} from "./work-in-progress";
import { WorkContinuityPanel } from "./work-continuity-panel";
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
	import("./work-cases-pages").then((m) => ({ default: m.WorkCasesPage })),
);

const TAB_LABELS: Record<WorkTab, string> = {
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
	total: number;
}): WorkTab | undefined {
	if (!needsYou.ready) return undefined;
	return needsYou.total > 0 ? "needs-you" : "in-progress";
}

function plannedViewSelect(
	plan: PlannedView | undefined,
	navigate: (search: WorkHomeSearch) => void,
) {
	return (
		<Select
			value={plan ?? "work"}
			items={PLANNED_LABELS}
			onValueChange={(value) =>
				navigate({
					tab: "planned",
					...(!value || value === "work" ? {} : { plan: value as PlannedView }),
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

/**
 * Work: one page header and one list. The segmented filter switches between
 * Needs you (decisions, approvals, questions and proposed work), In progress
 * (what moves, waits and is stuck), Planned (the Work table, or projects,
 * goals and work groups) and Done (the finished part of the Work table).
 */
export function WorkPage({
	search,
	navigate,
}: {
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
}) {
	useOsLocale();
	const needsYou = useNeedsYouList();
	const progress = useInProgress();
	const tab = search.tab ?? defaultWorkTab(needsYou);
	const plannedApp = useInstalledApp(
		PLANNED_WORK_ENTRY,
		tab === "planned" && !search.plan,
	);
	useDocumentTitle(tab ? `${TAB_LABELS[tab]} · Work` : "Work");
	const counts: Partial<Record<WorkTab, string>> = {
		...(needsYou.ready && needsYou.total > 0
			? { "needs-you": `${needsYou.total}${needsYou.more ? "+" : ""}` }
			: {}),
		...(progress.rows?.length
			? { "in-progress": String(progress.rows.length) }
			: {}),
	};
	const segments = (
		<SegmentedControl
			ariaLabel="Show Work"
			className="lg:shrink-0"
			value={tab ?? "needs-you"}
			onValueChange={(value) =>
				navigate({
					tab: value,
					...(search.project ? { project: search.project } : {}),
					...(search.kind ? { kind: search.kind } : {}),
				})
			}
			options={WORK_TABS.map((value) => ({
				value,
				label: counts[value] ? (
					<>
						{TAB_LABELS[value]}{" "}
						<span className="text-kumo-subtle tabular-nums">
							{counts[value]}
						</span>
					</>
				) : (
					TAB_LABELS[value]
				),
				ariaLabel: counts[value]
					? `${TAB_LABELS[value]}, ${counts[value]}`
					: TAB_LABELS[value],
			}))}
		/>
	);
	const plannedLead = (
		<div className="flex min-w-0 flex-wrap items-center gap-2 lg:flex-nowrap">
			{segments}
			{plannedViewSelect(search.plan, navigate)}
		</div>
	);
	return (
		<PageShell
			width="full"
			className="max-sm:gap-4"
			title="Work"
			descriptionClassName="max-sm:hidden"
			announceDescription
			description={
				progress.rows
					? inProgressHeadline(
							progress.rows,
							needsYou.ready ? needsYou.total : null,
						)
					: "What needs you, what is moving, and what is planned."
			}
		>
			{tab === "needs-you" ? (
				<WorkNeedsYou
					list={needsYou}
					search={search}
					navigate={navigate}
					toolbarLead={segments}
				/>
			) : tab === "in-progress" ? (
				<WorkInProgress progress={progress} toolbarLead={segments} />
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
								onFiltersChange: (filters) =>
									navigate({ tab: "planned", ...filters }),
							}}
						/>
						<WorkContinuityPanel />
					</Suspense>
				) : (
					<ListLayout filters={plannedLead}>
						<Suspense fallback={<ListLoading />}>
							{search.plan === "groups" ? (
								<WorkCasesPage />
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
						toolbarLead={segments}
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
