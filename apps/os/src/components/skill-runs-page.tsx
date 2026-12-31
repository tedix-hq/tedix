import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { useContext, useMemo } from "react";
import { Button } from "@/components/kumo/button";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import { RunAgainContext } from "@/components/skill-run-again-context";
import { SkillRunFailureNotice } from "@/components/skill-run-failure-notice";
import { SkillRunTable } from "@/components/skill-run-table";
import { skillRunsQueryOptions } from "@/lib/query-options/skills";
import {
	SKILL_RUN_PAGE_SIZE,
	type SkillRunRange,
	type SkillRunsSearch,
	hasActiveSkillRun,
	hasSkillRunFilter,
	skillRunLogFilter,
} from "@/lib/skill-runs-search";
import { latestSkillFailure } from "@/lib/skill-run-latest-failure";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const STATUS_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "failed", label: "Failed" },
	{ value: "running", label: "Running" },
	{ value: "queued", label: "Queued" },
	{ value: "paused", label: "Paused" },
	{ value: "completed", label: "Completed" },
	{ value: "canceled", label: "Canceled" },
	{ value: "skipped", label: "Skipped" },
] as const;

const TRIGGER_OPTIONS = [
	{ value: "all", label: "Started by anything" },
	{ value: "scheduled", label: "Scheduled" },
	{ value: "manual", label: "Manual" },
	{ value: "agent", label: "Agent or app" },
	{ value: "test", label: "Test" },
] as const;

const RANGE_OPTIONS = [
	{ value: "all", label: "All time" },
	{ value: "day", label: "Last 24 hours" },
	{ value: "week", label: "Last 7 days" },
	{ value: "month", label: "Last 30 days" },
] as const;

const NO_FILTER = {
	status: undefined,
	trigger: undefined,
	range: undefined,
	revision: undefined,
} satisfies Partial<SkillRunsSearch>;

function FilterSelect({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: readonly { value: string; label: string }[];
	onChange: (value: string | undefined) => void;
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) =>
				onChange(next == null || next === "all" ? undefined : String(next))
			}
		>
			<SelectTrigger aria-label={label} className="w-full sm:w-auto">
				<SelectValue>
					{options.find((option) => option.value === value)?.label ?? value}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function SkillRunsPage({
	search,
	updateSearch,
}: {
	search: SkillRunsSearch;
	updateSearch: (patch: Partial<SkillRunsSearch>) => void;
}) {
	const { skillId } = useParams({ from: "/_session/_tenant/skills/$skillId" });
	const page = search.page ?? 1;
	const canCancel = useCanManageTedis();
	// The server lets only a signed-in owner or admin clear the lock.
	const role = useOsOperationalContext().data?.authority.role;
	const canClearLock = role === "owner" || role === "admin";
	const runAgain = useContext(RunAgainContext);
	// The range start is fixed while the filters stand, so polling a running
	// run re-reads one list instead of a new one every minute.
	const filter = useMemo(
		() => skillRunLogFilter(search),
		[search.status, search.trigger, search.revision, search.range, search.page],
	);
	const runs = useQuery({
		...skillRunsQueryOptions(skillId, filter, SKILL_RUN_PAGE_SIZE),
		refetchInterval: (query) =>
			hasActiveSkillRun(query.state.data?.runs ?? []) ? 5_000 : false,
	});
	// Filters must not hide that the skill is failing now, so this reads the
	// newest runs; with no filter set it is the list below.
	const newest = useQuery(
		skillRunsQueryOptions(skillId, undefined, SKILL_RUN_PAGE_SIZE),
	);
	const failure = latestSkillFailure(
		newest.data?.runs ?? [],
		SKILL_RUN_PAGE_SIZE,
	);
	// A filter change starts again at the newest runs.
	const setFilter = (patch: Partial<SkillRunsSearch>) =>
		updateSearch({ ...patch, page: undefined });
	const rows = runs.data?.runs ?? [];
	const revisions = [
		...new Set(
			[search.revision, ...rows.map((run) => run.skillRevision)].filter(
				(revision): revision is number => revision != null,
			),
		),
	].sort((a, b) => b - a);
	const filtered = hasSkillRunFilter(search);
	return (
		<PageSection aria-labelledby="skill-run-history-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-run-history-title">Run history</SectionTitle>
					<SectionDescription>
						Each run: how it ended, what started it, when, how long it took,
						what came of it and what it was given. Open a run for its steps.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{failure ? (
				<SkillRunFailureNotice
					failure={failure}
					onRunAgain={canCancel ? (runAgain ?? undefined) : undefined}
					onShowFailed={
						search.status === "failed"
							? undefined
							: () => setFilter({ ...NO_FILTER, status: "failed" })
					}
				/>
			) : null}
			<SegmentedControl
				ariaLabel="Filter skill runs"
				className="w-full sm:w-fit"
				value={search.status ?? "all"}
				onValueChange={(value) =>
					setFilter({
						status:
							value === "all"
								? undefined
								: (value as SkillRunsSearch["status"]),
					})
				}
				options={STATUS_OPTIONS}
			/>
			<div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
				<FilterSelect
					label="Filter by what started the run"
					value={search.trigger ?? "all"}
					options={TRIGGER_OPTIONS}
					onChange={(value) =>
						setFilter({ trigger: value as SkillRunsSearch["trigger"] })
					}
				/>
				<FilterSelect
					label="Filter by time"
					value={search.range ?? "all"}
					options={RANGE_OPTIONS}
					onChange={(value) =>
						setFilter({ range: value as SkillRunRange | undefined })
					}
				/>
				<FilterSelect
					label="Filter by version"
					value={search.revision ? String(search.revision) : "all"}
					options={[
						{ value: "all", label: "All versions" },
						...revisions.map((revision) => ({
							value: String(revision),
							label: `Version ${revision}`,
						})),
					]}
					onChange={(value) =>
						setFilter({ revision: value ? Number(value) : undefined })
					}
				/>
				{filtered ? (
					<Button variant="ghost" onClick={() => setFilter(NO_FILTER)}>
						Clear filters
					</Button>
				) : null}
			</div>
			<ListState
				query={runs}
				label="runs"
				// SkillRunTable says why it is empty: no runs, or none that match.
				isEmpty={false}
				empty={null}
			>
				<SkillRunTable
					runs={rows}
					filtered={filtered}
					statusOnly={
						Boolean(search.status) &&
						!search.trigger &&
						!search.range &&
						!search.revision
					}
					page={page}
					canCancel={canCancel}
					canClearLock={canClearLock}
					onRunAgain={canCancel ? (runAgain ?? undefined) : undefined}
				/>
				{page > 1 || rows.length >= SKILL_RUN_PAGE_SIZE ? (
					<nav
						aria-label="Run history pages"
						className="flex items-center justify-between gap-3"
					>
						<Button
							variant="secondary"
							disabled={page <= 1}
							onClick={() =>
								updateSearch({ page: page > 2 ? page - 1 : undefined })
							}
						>
							Newer runs
						</Button>
						<Text role="label" tone="secondary">
							Page {page}
						</Text>
						<Button
							variant="secondary"
							disabled={rows.length < SKILL_RUN_PAGE_SIZE}
							onClick={() => updateSearch({ page: page + 1 })}
						>
							Older runs
						</Button>
					</nav>
				) : null}
			</ListState>
		</PageSection>
	);
}
