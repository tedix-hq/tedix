import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ComputerCard, computersHeadline } from "@/components/computer-card";
import { plural } from "@/components/computers-badges";
import { machineReportGroups } from "@/components/host-agent-rows";
import { TableSection } from "@/components/host-agent-sections";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { LinkedMacsSection } from "@/components/linked-macs";
import { ProblemBanner } from "@/components/runner-problem-banner";
import { RunnersNowUnavailable } from "@/components/runners-now-block";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { isAgentLane } from "@/lib/computer-agent-rows";
import { isLocalSession } from "@/lib/local-inference";
import {
	dispatcherHealthQueryOptions,
	workRunnerAttemptsQueryOptions,
	workRunningAttemptsQueryOptions,
} from "@/lib/query-options/work-operations";
import {
	type RunnerProblemGroup,
	groupRunnerProblems,
} from "@/lib/runner-skip-reasons";
import { absoluteTime } from "@/lib/time";
import { workRefreshOptions } from "@/lib/work-refresh";
import { groupRunnersByMachine } from "@/lib/work-runners";

const queueLabels = new Map([
	["waiting_on_person", ["question for you", "questions for you"]],
	["approval_required", ["approval", "approvals"]],
	["coordinator_hold", ["paused", "paused"]],
]);

export function ComputersPage() {
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		...workRefreshOptions,
		refetchInterval: 30_000,
	});
	const currentRoutingRevision = health.data?.currentRoutingRevision;
	const attemptsQuery = useQuery({
		...workRunnerAttemptsQueryOptions(),
		...workRefreshOptions,
		refetchInterval: 30_000,
	});
	const runningQuery = useQuery({
		...workRunningAttemptsQueryOptions(),
		...workRefreshOptions,
		refetchInterval: 30_000,
	});
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, []);
	const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());
	const toggleRow = (key: string) => {
		setOpenRows((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	if (health.isLoadingError) {
		return (
			<RunnersNowUnavailable
				retrying={health.isFetching}
				onRetry={() => void health.refetch()}
			/>
		);
	}
	if (health.isPending) return <WorkListSkeleton label="Loading computers" />;
	if (attemptsQuery.isLoadingError || runningQuery.isLoadingError) {
		return (
			<WorkReadFailure
				title="Could not load agent activity"
				error={
					runningQuery.isLoadingError ? runningQuery.error : attemptsQuery.error
				}
				retrying={attemptsQuery.isFetching || runningQuery.isFetching}
				onRetry={() =>
					Promise.all([attemptsQuery.refetch(), runningQuery.refetch()])
				}
			/>
		);
	}

	const failedRefreshes = [health, attemptsQuery, runningQuery].filter(
		(query) => query.isRefetchError,
	);
	const retryingRefresh = failedRefreshes.some((query) => query.isFetching);
	const refreshNotice = failedRefreshes.length > 0 && (
		<Alert
			role="status"
			variant="warning"
			title="Could not refresh computers. Showing the last loaded data."
			action={
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={retryingRefresh}
					onClick={() => {
						for (const query of failedRefreshes) void query.refetch();
					}}
				>
					{retryingRefresh ? "Trying again…" : "Try again"}
				</Button>
			}
		/>
	);
	const reports = health.data.data.filter(isAgentLane);
	if (reports.length === 0) {
		return (
			<>
				{refreshNotice}
				<LinkedMacsSection now={now} />
				<Empty
					title="No computers yet"
					description={
						isLocalSession()
							? "Set up an agent in the Tedix app to run your tasks on this Mac."
							: "Set up the Tedix app on a computer so agents there can pick up Work for your organization."
					}
					contents={<Link href="/install">Set up this computer</Link>}
				/>
			</>
		);
	}
	if (attemptsQuery.isPending || runningQuery.isPending) {
		return <WorkListSkeleton label="Loading agent activity" />;
	}

	const attempts = attemptsQuery.data.data;
	const running = runningQuery.data.data;
	const problems: RunnerProblemGroup[] = [];
	const queueLinks = [];
	for (const problem of groupRunnerProblems(reports, now)) {
		const labels = queueLabels.get(problem.id);
		if (labels) {
			queueLinks.push({
				id: problem.id,
				href: problem.actionHref,
				label: `${problem.count} ${labels[problem.count === 1 ? 0 : 1]}`,
			});
		} else {
			problems.push(problem);
		}
	}
	const { active, historical } = groupRunnersByMachine(reports, now);

	// Titles from attempts and activity lists, so skipped tasks show real names when known.
	const workTitles = new Map<string, string>();
	for (const { workItem } of attempts) {
		if (workItem.title) workTitles.set(workItem.id, workItem.title);
	}
	for (const report of reports) {
		const activity = report.duty?.activity;
		if (!activity) continue;
		for (const item of [...activity.current, ...activity.waiting]) {
			if (item.title) workTitles.set(item.id, item.title);
		}
		if (activity.lastCompleted?.title) {
			workTitles.set(activity.lastCompleted.id, activity.lastCompleted.title);
		}
	}

	return (
		<TooltipProvider>
			{refreshNotice}
			<PageSection aria-labelledby="computers-headline">
				<div className="grid gap-1">
					<Text
						as="h2"
						role="section"
						weight="semibold"
						tone="strong"
						id="computers-headline"
						data-computers-headline
					>
						{computersHeadline(active, running, now)}
					</Text>
					{queueLinks.length > 0 ? (
						<ul
							aria-label="Work waiting"
							className="m-0 flex list-none flex-wrap items-center gap-x-2 p-0 type-tedix-caption"
						>
							{queueLinks.map(({ id, href, label }, index) => (
								<li key={id} className="flex items-center gap-2">
									{index > 0 ? <span aria-hidden="true">·</span> : null}
									<Link href={href}>{label}</Link>
								</li>
							))}
						</ul>
					) : null}
				</div>
				{problems.map((problem) => (
					<ProblemBanner key={problem.id} problem={problem} />
				))}
				{active.length === 0 ? (
					<Empty
						appearance="quiet"
						title="No computer has reported recently"
						description="Turn on an agent in the Tedix app, in Settings > Agents, to see that computer here."
					/>
				) : null}
				{active.map((group) => (
					<ComputerCard
						key={group.reporterId}
						group={group}
						currentRoutingRevision={currentRoutingRevision}
						attempts={attempts}
						running={running}
						quotaAttempts={active.length === 1 ? attempts : undefined}
						now={now}
						workTitles={workTitles}
						openRows={openRows}
						onToggleRow={toggleRow}
					/>
				))}
			</PageSection>

			<TableSection
				title="Machines"
				columns={["Computer", "CLI version", "Last report", "Write tools"]}
				rows={machineReportGroups(reports).map(
					({ id, name, cliVersion, latest, writeEnabled }) => ({
						id,
						cells: [
							name,
							cliVersion ?? "Not reported",
							<time dateTime={latest.reportedAt}>
								{absoluteTime(latest.reportedAt)}
							</time>,
							writeEnabled == null
								? "Not reported"
								: writeEnabled
									? "On"
									: "Off",
						],
					}),
				)}
			/>

			<LinkedMacsSection now={now} />

			{historical.length > 0 ? (
				<Collapsible className="min-w-0">
					<CollapsibleDefaultTrigger>
						Not seen recently ({plural(historical.length, "computer")})
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<PageSection
							aria-label="Computers not seen recently"
							className="mt-3"
						>
							{historical.map((group) => (
								<ComputerCard
									key={`historical-${group.reporterId}`}
									group={group}
									currentRoutingRevision={currentRoutingRevision}
									attempts={attempts}
									running={[]}
									now={now}
									workTitles={workTitles}
									openRows={openRows}
									onToggleRow={toggleRow}
								/>
							))}
						</PageSection>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</TooltipProvider>
	);
}
