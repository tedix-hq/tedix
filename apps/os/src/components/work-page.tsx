import { Link as RouterLink } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
	PageToolbar,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { LoadingArea } from "@/components/loading-area";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	type PlannedView,
	type WorkHomeSearch,
	type WorkTab,
} from "@/lib/work-home-search";
import { OS_COPY } from "@/shared/os-copy";
import {
	inProgressHeadline,
	useInProgress,
	WorkInProgress,
} from "./work-in-progress";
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
export function defaultWorkTab(needsYou: {
	ready: boolean;
	total: number;
}): WorkTab | undefined {
	if (!needsYou.ready) return undefined;
	return needsYou.total > 0 ? "needs-you" : "in-progress";
}

function WorkPlanned({
	search,
	navigate,
}: {
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
}) {
	const plan = search.plan;
	return (
		<>
			<PageToolbar appearance="inline">
				<KumoTabs
					aria-label="Planned work"
					value={plan ?? "work"}
					onValueChange={(value) =>
						navigate({
							tab: "planned",
							...(value === "work" ? {} : { plan: value as PlannedView }),
						})
					}
					tabs={(["work", "projects", "goals", "groups"] as const).map(
						(value) => ({ value, label: PLANNED_LABELS[value] }),
					)}
				/>
			</PageToolbar>
			<Suspense fallback={<LoadingArea className="h-64" />}>
				{plan === "projects" || plan === "goals" ? (
					<OrganizationPortfolioApp lead={plan} />
				) : plan === "groups" ? (
					<WorkCasesPage />
				) : (
					<WorkItemsView
						filters={search}
						onFiltersChange={(filters) =>
							navigate({ tab: "planned", ...filters })
						}
					/>
				)}
			</Suspense>
		</>
	);
}

/**
 * Work: one page header and four tabs. Needs you merges decisions, approvals,
 * questions and proposed work; In progress shows what moves, waits and is
 * stuck; Planned holds all work, projects, goals and work groups; Done is the
 * finished history.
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
	useDocumentTitle(tab ? `${TAB_LABELS[tab]} · Work` : "Work");
	const counts: Partial<Record<WorkTab, string>> = {
		...(needsYou.ready && needsYou.total > 0
			? { "needs-you": `${needsYou.total}${needsYou.more ? "+" : ""}` }
			: {}),
		...(progress.rows?.length
			? { "in-progress": String(progress.rows.length) }
			: {}),
	};
	return (
		// Tighter on a phone, where the Deck fits its card to the room below.
		<Page width="full" className="max-sm:gap-4">
			<PageHeader>
				<PageHeading>
					<PageTitle>Work</PageTitle>
					{/* The tab counts say the same on a phone, where the Deck needs the room. */}
					<PageDescription aria-live="polite" className="max-sm:hidden">
						{progress.rows
							? inProgressHeadline(
									progress.rows,
									needsYou.ready ? needsYou.total : null,
								)
							: "What needs you, what is moving, and what is planned."}
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<KumoTabs
				aria-label="Work"
				variant="underline"
				value={tab ?? ""}
				tabs={(Object.keys(TAB_LABELS) as WorkTab[]).map((value) => ({
					value,
					label: counts[value]
						? `${TAB_LABELS[value]} ${counts[value]}`
						: TAB_LABELS[value],
					nativeButton: false,
					render: (
						<RouterLink
							to="/work"
							search={{ tab: value }}
							aria-current={tab === value ? "page" : undefined}
							preload="intent"
						/>
					),
				}))}
			/>
			{tab === "needs-you" ? (
				<WorkNeedsYou list={needsYou} search={search} navigate={navigate} />
			) : tab === "in-progress" ? (
				<WorkInProgress progress={progress} />
			) : tab === "planned" ? (
				<WorkPlanned search={search} navigate={navigate} />
			) : tab === "done" ? (
				<Suspense fallback={<LoadingArea className="h-64" />}>
					<WorkItemsView
						done
						filters={search}
						onFiltersChange={(filters) => navigate({ tab: "done", ...filters })}
					/>
				</Suspense>
			) : (
				<LoadingArea className="h-64" />
			)}
		</Page>
	);
}
