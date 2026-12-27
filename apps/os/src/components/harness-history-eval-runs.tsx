import { useQuery } from "@tanstack/react-query";
import type {
	HarnessEvalResult,
	HarnessEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { plainToolTitle } from "@/lib/approval-titles";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	harnessEvalResultsQueryOptions,
	harnessEvalRunsQueryOptions,
} from "@/lib/query-options/harness";
import { Created, HistoryEmpty, newestFirst } from "./harness-history-display";

type RunFilter = "all" | "passed" | "failed";

function filterRuns(
	runs: readonly HarnessEvalRun[],
	filter: RunFilter,
): HarnessEvalRun[] {
	return newestFirst(runs).filter(
		(run) =>
			filter === "all" || (filter === "passed" ? run.eligible : !run.eligible),
	);
}

const RUN_FILTERS: { value: RunFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "passed", label: "Passed" },
	{ value: "failed", label: "Failed" },
];

/** Results of one run: same version, lane and task set, newest first. */
function resultsForRun(
	results: readonly HarnessEvalResult[],
	run: HarnessEvalRun,
): HarnessEvalResult[] {
	return newestFirst(results).filter(
		(result) =>
			(result.lane ?? null) === run.lane && result.taskSetId === run.taskSetId,
	);
}

/** Case-by-case results of one eval run (case, pass/fail, score). */
function EvalRunResults({
	tediId,
	run,
}: {
	tediId: string;
	run: HarnessEvalRun;
}) {
	const results = useQuery({
		...harnessEvalResultsQueryOptions(tediId, run.harnessVersionId),
		staleTime: 60_000,
	});
	return (
		<div data-slot="harness-eval-results" className="grid min-w-0 gap-1">
			{results.isPending && <ListSkeleton rows={1} />}
			{results.isError && (
				<LoadError
					title={
						isAuthorizationError(results.error)
							? "You do not have access to these results"
							: "Results could not be loaded"
					}
					error={results.error}
					onRetry={() => {
						void results.refetch();
					}}
					retrying={results.isFetching}
				/>
			)}
			{results.isSuccess &&
				(() => {
					const rows = resultsForRun(results.data.results, run);
					return rows.length === 0 ? (
						<Text as="span" role="label" tone="secondary">
							No results were kept for this test.
						</Text>
					) : (
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{rows.map((result, index) => (
								<li
									key={result.id}
									data-eval-result={result.id}
									data-status={result.passed ? "passed" : "failed"}
									className="flex min-w-0 flex-wrap items-center gap-1.5"
								>
									<Badge variant={result.passed ? "success" : "warning"}>
										{result.passed ? "Passed" : "Did not pass"}
									</Badge>
									<span
										className="min-w-0 break-all type-tedix-body"
										title={result.id}
									>
										Task {index + 1}
									</span>
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="tabular-nums"
									>
										score {formatPercent(result.score)} ·{" "}
										<Created at={result.createdAt} />
									</Text>
								</li>
							))}
						</ul>
					);
				})()}
		</div>
	);
}

function EvalRunRow({ run, tediId }: { run: HarnessEvalRun; tediId?: string }) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	return (
		<li
			data-eval-run={run.id}
			data-status={run.eligible ? "passed" : "failed"}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={run.eligible ? "success" : "warning"}>
					{run.eligible ? "Passed" : "Failed"}
				</Badge>
				<Text as="strong" role="body" tone="strong" weight="medium">
					{plainToolTitle(run.lane)}
				</Text>
			</span>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(run.passed)} of {formatCount(run.total)} tasks passed ·
				average score {formatPercent(run.meanScore)} ·{" "}
				<Created at={run.createdAt} />
			</Text>
			{tediId && (
				<>
					<Button
						type="button"
						variant="link"
						size="sm"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
						className="w-fit"
					>
						{open ? "Hide results" : "Show results"}
					</Button>
					{open && <EvalRunResults tediId={tediId} run={run} />}
				</>
			)}
		</li>
	);
}

export function HarnessEvalRuns({ tediId }: { tediId: string }) {
	const [runFilter, setRunFilter] = useState<RunFilter>("all");
	const runs = useQuery({
		...harnessEvalRunsQueryOptions(tediId),
		staleTime: 60_000,
	});
	const runRows = runs.data ? filterRuns(runs.data.runs, runFilter) : [];

	return (
		<div data-slot="harness-eval-runs" className="grid min-w-0 gap-1.5">
			<Text as="span" role="label" tone="secondary">
				Tests
			</Text>
			<SegmentedControl
				ariaLabel="Filter tests by result"
				value={runFilter}
				onValueChange={setRunFilter}
				options={RUN_FILTERS}
				compact
			/>
			{runs.isPending && <ListSkeleton rows={2} />}
			{runs.isError && (
				<LoadError
					title={
						isAuthorizationError(runs.error)
							? "You do not have access to the tests"
							: "The tests could not be loaded"
					}
					error={runs.error}
					onRetry={() => {
						void runs.refetch();
					}}
					retrying={runs.isFetching}
				/>
			)}
			{runs.isSuccess &&
				(runRows.length === 0 ? (
					<HistoryEmpty
						title={
							runFilter === "all" ? "No tests yet" : "No tests with this result"
						}
						description={
							runFilter === "all"
								? "Tests of this tedi's setup show up here."
								: "Choose another result to see more."
						}
					/>
				) : (
					<ul className="m-0 grid list-none gap-0.5 p-0">
						{runRows.map((run) => (
							<EvalRunRow key={run.id} run={run} tediId={tediId} />
						))}
					</ul>
				))}
		</div>
	);
}
