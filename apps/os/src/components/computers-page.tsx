import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { Fragment, useEffect, useId, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { ProblemBanner } from "@/components/runner-problem-banner";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Meter } from "@/components/kumo/meter";
import { PageSection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { WorkListSkeleton } from "@/components/work-surface-primitives";
import { LinkedMacsSection } from "@/components/linked-macs";
import { RunnersNowUnavailable } from "@/components/runners-now-block";
import {
	dispatcherHealthQueryOptions,
	workRunnerAttemptsQueryOptions,
	workRunningAttemptsQueryOptions,
} from "@/lib/query-options/work-operations";
import { sentenceCase } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	type ComputerAgentRow,
	type HostedSession,
	type UnmatchedLaneTasks,
	computerAgentRows,
	isAgentLane,
} from "@/lib/computer-agent-rows";
import {
	type RunnerMachineGroup,
	type WorkAttemptProjection,
	formatNativeActivityShort,
	formatPhaseLabel,
	groupRunnersByMachine,
	laneTaskCount,
	runnerRecentRuns,
	runnerStatus,
	runnerTodayOutcomes,
} from "@/lib/work-runners";
import {
	type RunnerProblemGroup,
	type SkipCategory,
	formatSkipDetail,
	groupRunnerProblems,
	parseSkipReason,
	summarizeRunnerSkips,
} from "@/lib/runner-skip-reasons";
import { machineRunnerQuotas } from "@/lib/runner-quota";
import { runnerExecutorName } from "@/lib/runner-names";

function TimeWithTooltip({
	iso,
	now,
	prefix,
}: {
	iso: string;
	now: number;
	prefix?: string;
}) {
	const exact = absoluteTime(iso);
	const rel = relativeTime(iso, new Date(now));
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<time
						dateTime={iso}
						tabIndex={0}
						className="cursor-default whitespace-nowrap text-kumo-subtle underline decoration-kumo-hairline decoration-dotted underline-offset-2"
					/>
				}
			>
				{prefix ? `${prefix} ${rel}` : rel}
			</TooltipTrigger>
			<TooltipContent>{exact}</TooltipContent>
		</Tooltip>
	);
}

const queueLabels = new Map([
	["waiting_on_person", ["question for you", "questions for you"]],
	["approval_required", ["approval", "approvals"]],
	["coordinator_hold", ["paused", "paused"]],
]);

function plural(count: number, singular: string, pluralForm = `${singular}s`) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function skipBadgeVariant(
	category: SkipCategory,
): "warning" | "error" | "secondary" {
	switch (category) {
		case "coordinator_hold":
		case "held":
		case "waiting_on_person":
		case "approval":
		case "quota":
		case "parked":
		case "access":
			return "warning";
		default:
			return "secondary";
	}
}

export function attemptOutcomeBadge(
	attempt: WorkAttemptProjection["attempt"],
): {
	label: string;
	variant: "success" | "secondary" | "warning" | "error" | "info";
} {
	if (attempt.outcome === "succeeded") {
		return { label: "Succeeded", variant: "success" };
	}
	if (attempt.outcome === "landed_unverified") {
		return { label: "Shipped, not checked", variant: "info" };
	}
	if (
		attempt.outcome === "failed" ||
		attempt.outcome === "expired" ||
		attempt.outcome === "rejected"
	) {
		return {
			label:
				attempt.outcome === "expired"
					? "Expired"
					: attempt.outcome === "rejected"
						? "Rejected"
						: "Failed",
			variant: "error",
		};
	}
	if (attempt.outcome === "cancelled") {
		return { label: "Cancelled", variant: "secondary" };
	}
	if (attempt.runtimeState === "waiting") {
		return { label: "Waiting", variant: "warning" };
	}
	if (attempt.runtimeState === "running") {
		return { label: "Working", variant: "success" };
	}
	if (attempt.runtimeState === "queued") {
		return { label: "Queued", variant: "secondary" };
	}
	if (attempt.runtimeState === "retrying") {
		return { label: "Retrying", variant: "warning" };
	}
	return { label: sentenceCase(attempt.runtimeState), variant: "secondary" };
}

type TodayBadge = {
	count: number;
	label: string;
	detail?: string;
	variant: "success" | "error" | "info" | "warning";
};

function todayBadges(outcomes: ReturnType<typeof runnerTodayOutcomes>) {
	const badges: TodayBadge[] = [
		{ count: outcomes.succeeded, label: "succeeded", variant: "success" },
		{ count: outcomes.failed, label: "failed", variant: "error" },
		{
			count: outcomes.landedUnverified,
			label: "shipped",
			detail: "shipped, not checked",
			variant: "info",
		},
		{
			count: outcomes.waitingOnPerson,
			label: "waiting",
			detail: "waiting for you",
			variant: "warning",
		},
	];
	return badges.filter(({ count }) => count > 0);
}

function RunnerDetailsPanel({
	id,
	name,
	lane,
	attempts,
	now,
	workTitles,
	outcomes,
}: {
	id: string;
	name: string;
	lane: DispatcherHealthReport;
	attempts: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
	outcomes: ReturnType<typeof todayBadges>;
}) {
	const skips = lane.duty?.skips?.entries ?? [];
	const waiting = lane.duty?.activity?.waiting ?? [];
	const waitingRetryById = new Map<string, string>();
	for (const item of waiting) {
		if (item.retryAt) waitingRetryById.set(item.id, item.retryAt);
	}
	const skipSummary = summarizeRunnerSkips(lane);
	const reliability = lane.duty?.reliability?.runners ?? [];
	const recentRuns = runnerRecentRuns(lane, attempts);

	const observedAt = lane.duty?.observedAt ?? lane.observedAt;
	const hasDiagnostics =
		Boolean(lane.duty?.lastProblem) ||
		(lane.duty?.restartsLastHour ?? 0) > 0 ||
		reliability.length > 0;
	const hasSkips =
		skips.length > 0 ||
		waiting.length > 0 ||
		skipSummary.idleBreakdown.length > 0;
	const hasRuns = recentRuns.length > 0;

	return (
		<div
			id={id}
			data-runner-details={lane.lane}
			className="grid min-w-0 gap-4 bg-kumo-recessed/50 p-3 sm:p-4"
		>
			{hasDiagnostics ? (
				<div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
					{lane.duty?.lastProblem ? (
						<Text as="p" role="body" className="min-w-0 break-words">
							<span className="font-medium text-kumo-strong">Problem:</span>{" "}
							{parseSkipReason(lane.duty.lastProblem).detail}
						</Text>
					) : null}
					{reliability.map((entry) => (
						<Badge key={entry.runner} variant="secondary">
							Last 24 hours: {entry.held} paused, {entry.supervisorKills}{" "}
							restarted
						</Badge>
					))}
					{(lane.duty?.restartsLastHour ?? 0) > 0 ? (
						<Badge variant="warning">
							{lane.duty!.restartsLastHour} restarts in last hour
						</Badge>
					) : null}
				</div>
			) : null}

			{outcomes.length > 0 ? (
				<section aria-label={`Today for ${name}`} className="grid gap-2">
					<Text as="h4" role="control" weight="semibold" tone="strong">
						Today
					</Text>
					<div className="flex flex-wrap gap-1.5">
						{outcomes.map(({ count, label, detail, variant }) => (
							<Badge key={label} variant={variant}>
								{count} {detail ?? label}
							</Badge>
						))}
					</div>
				</section>
			) : null}

			{!hasSkips && !hasRuns ? (
				<Empty appearance="inline">
					<EmptyHeader>
						<EmptyTitle>No skipped tasks or recent runs</EmptyTitle>
						<EmptyDescription>
							This agent has not skipped a task or finished a run yet.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<div className="grid min-w-0 gap-4 lg:grid-cols-2">
					{hasSkips ? (
						<section
							aria-label={`Tasks ${name} skipped`}
							className="grid min-w-0 content-start gap-2"
						>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Text as="h4" role="control" weight="semibold" tone="strong">
									Tasks it couldn't take
								</Text>
								{skipSummary.idleBreakdown.length > 0 ? (
									<div className="flex flex-wrap items-center gap-1.5">
										<Text as="span" role="caption" tone="secondary">
											Totals ({skipSummary.idleTotal}
											{skipSummary.incomplete ? "+" : ""}):
										</Text>
										{skipSummary.idleBreakdown.map((item) => (
											<Badge key={item} variant="secondary">
												{item}
											</Badge>
										))}
									</div>
								) : null}
							</div>
							{skipSummary.sampleLabel ? (
								<Text as="p" role="caption" tone="secondary">
									{skipSummary.sampleLabel}
								</Text>
							) : null}
							{skips.length > 0 ? (
								<ul className="m-0 grid list-none gap-2 p-0">
									{skips.map((skip) => {
										const parsed = parseSkipReason(skip.reason);
										const retryAt =
											skip.retryAt ??
											waitingRetryById.get(skip.workItemId) ??
											null;
										const detail = formatSkipDetail(parsed.detail, retryAt);
										const title =
											workTitles.get(skip.workItemId) ??
											`Work ${skip.workItemId.slice(0, 8)}`;
										return (
											<Surface
												key={`${skip.workItemId}-${skip.since}`}
												render={<li />}
												className="grid min-w-0 gap-1 p-2.5"
											>
												<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
													<div className="flex min-w-0 flex-wrap items-center gap-2">
														<Badge variant={skipBadgeVariant(parsed.category)}>
															{parsed.badgeLabel}
														</Badge>
														<Link
															href={`/work/items/${skip.workItemId}`}
															variant="record"
															className="min-w-0 max-w-full"
														>
															<Text as="span" truncate>
																{title}
															</Text>
														</Link>
													</div>
													<div className="flex flex-wrap items-center gap-2 text-kumo-subtle type-tedix-caption">
														{retryAt ? (
															<TimeWithTooltip
																iso={retryAt}
																now={now}
																prefix="Retry"
															/>
														) : null}
														<TimeWithTooltip
															iso={skip.since}
															now={now}
															prefix={retryAt ? "Since" : undefined}
														/>
													</div>
												</div>
												<Text
													as="p"
													role="caption"
													tone="secondary"
													className="min-w-0 break-words"
												>
													{detail}
												</Text>
											</Surface>
										);
									})}
								</ul>
							) : waiting.length > 0 ? (
								<ul className="m-0 grid list-none gap-2 p-0">
									{waiting.map((item) => (
										<Surface
											key={item.id}
											render={<li />}
											className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-2.5"
										>
											<div className="flex min-w-0 flex-wrap items-center gap-2">
												<Badge
													variant={
														item.reason === "held" || item.reason === "reply"
															? "warning"
															: "secondary"
													}
												>
													{item.reason === "held"
														? "Paused"
														: item.reason === "reply"
															? "Waiting for you"
															: sentenceCase(item.reason)}
												</Badge>
												<Link
													href={`/work/items/${item.id}`}
													variant="record"
													className="min-w-0 max-w-full"
												>
													<Text as="span" truncate>
														{item.title ?? `Work ${item.id.slice(0, 8)}`}
													</Text>
												</Link>
											</div>
											{item.retryAt ? (
												<TimeWithTooltip
													iso={item.retryAt}
													now={now}
													prefix="Retry"
												/>
											) : null}
										</Surface>
									))}
								</ul>
							) : null}
						</section>
					) : null}

					{hasRuns ? (
						<section
							aria-label={`Recent runs for ${name}`}
							className="grid min-w-0 content-start gap-2"
						>
							<Text as="h4" role="control" weight="semibold" tone="strong">
								Recent runs ({recentRuns.length})
							</Text>
							<ul className="m-0 grid list-none gap-2 p-0">
								{recentRuns.map(({ attempt, workItem }) => {
									const badge = attemptOutcomeBadge(attempt);
									return (
										<Surface
											key={attempt.id}
											render={<li />}
											className="grid min-w-0 gap-1 p-2.5"
										>
											<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
												<div className="flex min-w-0 flex-wrap items-center gap-2">
													<Badge variant={badge.variant}>{badge.label}</Badge>
													<Link
														href={`/work/items/${workItem.id}`}
														variant="record"
														className="min-w-0 max-w-full"
													>
														<Text as="span" truncate>
															{workItem.title}
														</Text>
													</Link>
												</div>
												<TimeWithTooltip
													iso={attempt.finishedAt ?? attempt.startedAt}
													now={now}
												/>
											</div>
											{attempt.summary ? (
												<Text
													as="p"
													role="caption"
													tone="secondary"
													className="line-clamp-2 min-w-0 break-words"
												>
													{attempt.summary}
												</Text>
											) : null}
										</Surface>
									);
								})}
							</ul>
						</section>
					) : null}
				</div>
			)}

			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-kumo-subtle type-tedix-caption">
				<span>
					Last observed <TimeWithTooltip iso={observedAt} now={now} />
				</span>
				{lane.cliVersion ? <span>CLI {lane.cliVersion}</span> : null}
			</div>
		</div>
	);
}

function RunnerRow({
	lane,
	name,
	unmatched,
	attempts,
	now,
	workTitles,
	open,
	onToggle,
}: {
	lane: DispatcherHealthReport;
	name: string;
	/** The tasks left once some of this host's tasks show as sessions. */
	unmatched?: UnmatchedLaneTasks;
	attempts: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
	open: boolean;
	onToggle: () => void;
}) {
	const status = runnerStatus(lane, now);
	const detailsId = useId();
	const activity = lane.duty?.activity;
	const activeTasks = status.kind === "stopped" ? undefined : activity;
	const current = unmatched?.current ?? activeTasks?.current ?? [];
	const currentCount =
		unmatched?.count ?? activeTasks?.currentCount ?? current.length;
	const extraCurrent = Math.max(0, currentCount - current.length);
	const hasCurrentTasks = current.length > 0 || extraCurrent > 0;

	const lastPickedUp = lane.lastAdmissionAt;
	const lastFinished = activity?.lastCompleted;
	const hasLastActivity = Boolean(lastPickedUp || lastFinished);

	const outcomes = todayBadges(runnerTodayOutcomes(lane, attempts, now));
	const hasOutcomes = outcomes.length > 0;
	const skipBadgeLabel = summarizeRunnerSkips(lane).rowBadgeLabel;

	return (
		<Fragment>
			<TableRow data-runner-row={lane.lane} data-runner-state={status.kind}>
				<TableCell label="Agent" className="whitespace-normal align-top">
					<div className="flex min-w-0 items-center gap-1.5">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							icon={
								open ? (
									<CaretDown aria-hidden size={14} className="shrink-0" />
								) : (
									<CaretRight aria-hidden size={14} className="shrink-0" />
								)
							}
							aria-expanded={open}
							aria-controls={open ? detailsId : undefined}
							aria-label={`${open ? "Hide" : "Show"} details for ${name}`}
							onClick={onToggle}
							className="-ms-2 h-auto min-w-0 justify-start py-1 text-left font-medium text-kumo-strong"
						>
							<span data-agent-name>{name}</span>
						</Button>
						{skipBadgeLabel ? (
							<Badge variant="secondary" className="shrink-0">
								{skipBadgeLabel}
							</Badge>
						) : null}
					</div>
					{unmatched ? (
						<Text as="p" role="caption" tone="secondary">
							Tool not reported for these tasks
						</Text>
					) : null}
				</TableCell>
				<TableCell label="Status" className="whitespace-normal align-top">
					<Badge appearance="dot" variant={status.variant}>
						{status.label}
					</Badge>
				</TableCell>
				<TableCell
					label={hasCurrentTasks ? "Working on" : undefined}
					className={
						hasCurrentTasks
							? "whitespace-normal break-words align-top"
							: "whitespace-normal align-top max-sm:hidden!"
					}
				>
					{hasCurrentTasks ? (
						<div className="grid min-w-0 gap-1.5">
							{current.map((work) => {
								const stepLabel = work.nativeActivity
									? formatNativeActivityShort(work.nativeActivity)
									: null;
								return (
									<div key={work.id} className="grid min-w-0 gap-0.5">
										<Link
											href={`/work/items/${work.id}`}
											variant="record"
											className="min-w-0 max-w-full"
										>
											<Text as="span" truncate>
												{work.title ?? `Work ${work.id.slice(0, 8)}`}
											</Text>
										</Link>
										<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-kumo-subtle type-tedix-caption">
											<span>{formatPhaseLabel(work.phase)}</span>
											{work.nativeActivity && stepLabel ? (
												<TimeWithTooltip
													iso={work.nativeActivity.observedAt}
													now={now}
													prefix={stepLabel}
												/>
											) : null}
										</div>
									</div>
								);
							})}
							{extraCurrent > 0 ? (
								<Text role="caption" tone="secondary">
									+{extraCurrent} more running
								</Text>
							) : null}
						</div>
					) : null}
				</TableCell>
				<TableCell
					label={hasLastActivity ? "Last activity" : undefined}
					className={
						hasLastActivity
							? "whitespace-normal break-words align-top"
							: "whitespace-normal align-top max-sm:hidden!"
					}
				>
					{hasLastActivity ? (
						<div className="grid min-w-0 gap-1">
							{lastPickedUp ? (
								<div className="text-kumo-subtle type-tedix-caption">
									<TimeWithTooltip
										iso={lastPickedUp}
										now={now}
										prefix="Picked up"
									/>
								</div>
							) : null}
							{lastFinished ? (
								<div className="grid min-w-0 gap-0.5">
									<div className="text-kumo-subtle type-tedix-caption">
										<TimeWithTooltip
											iso={lastFinished.completedAt}
											now={now}
											prefix="Finished"
										/>
									</div>
									{lastFinished.title ? (
										<Link
											href={`/work/items/${lastFinished.id}`}
											variant="record"
											className="min-w-0 max-w-full"
										>
											<Text as="span" role="caption" truncate>
												{lastFinished.title}
											</Text>
										</Link>
									) : null}
								</div>
							) : null}
						</div>
					) : null}
				</TableCell>
				<TableCell
					label={hasOutcomes ? "Today" : undefined}
					className={
						hasOutcomes
							? "whitespace-normal align-top"
							: "whitespace-normal align-top max-sm:hidden!"
					}
				>
					{hasOutcomes ? (
						<div className="flex flex-wrap gap-1.5">
							{outcomes.slice(0, 2).map(({ count, label, variant }) => (
								<Badge
									key={label}
									variant={variant}
									className="whitespace-nowrap"
								>
									{count} {label}
								</Badge>
							))}
						</div>
					) : null}
				</TableCell>
			</TableRow>
			{open ? (
				<TableRow className="hover:bg-transparent">
					<TableCell
						colSpan={5}
						className="whitespace-normal p-0! max-sm:block"
					>
						<RunnerDetailsPanel
							id={detailsId}
							name={name}
							lane={lane}
							outcomes={outcomes}
							attempts={attempts}
							now={now}
							workTitles={workTitles}
						/>
					</TableCell>
				</TableRow>
			) : null}
		</Fragment>
	);
}

function isScheduledCheck(lane: DispatcherHealthReport) {
	return (
		lane.duty?.kind === "task" ||
		(!lane.duty && lane.lane === "supervisor-lead")
	);
}

/** "2 computers · 6 agents working on 11 tasks", counted from fresh reports. */
export function computersHeadline(
	groups: readonly RunnerMachineGroup[],
	running: readonly WorkAttemptProjection[],
	now: number,
): string {
	let working = 0;
	let tasks = 0;
	let unnamed = 0;
	for (const group of groups) {
		for (const row of computerAgentRows(group, running, now)) {
			if (row.kind === "session") {
				working++;
				tasks++;
				continue;
			}
			const lane = row.lane;
			if (isScheduledCheck(lane)) continue;
			if (runnerStatus(lane, now).kind !== "busy") continue;
			if (row.unmatched) {
				unnamed += row.unmatched.count;
			} else {
				working++;
				tasks += laneTaskCount(lane);
			}
		}
	}
	const computers = plural(groups.length, "computer");
	if (unnamed > 0) {
		const agents = working > 0 ? ` · ${plural(working, "agent")} working` : "";
		return `${computers}${agents} · ${plural(tasks + unnamed, "active task")}`;
	}
	return working > 0
		? `${computers} · ${plural(working, "agent")} working on ${plural(tasks, "task")}`
		: `${computers} · no agents working right now`;
}

function SessionRow({
	name,
	session,
	now,
}: {
	name: string;
	session: HostedSession;
	now: number;
}) {
	const { workItem, startedAt, observedAt } = session;
	return (
		<TableRow data-runner-row={session.key} data-runner-state="busy">
			<TableCell label="Agent" className="whitespace-normal align-top">
				<Text
					as="span"
					weight="medium"
					tone="strong"
					className="py-1"
					data-agent-name
				>
					{name}
				</Text>
			</TableCell>
			<TableCell label="Status" className="whitespace-normal align-top">
				<Badge appearance="dot" variant="success">
					Working
				</Badge>
			</TableCell>
			<TableCell
				label="Working on"
				className="whitespace-normal break-words align-top"
			>
				<div className="grid min-w-0 gap-0.5">
					<Link
						href={`/work/items/${workItem.id}`}
						variant="record"
						className="min-w-0 max-w-full"
					>
						<Text as="span" truncate>
							{workItem.title || `Work ${workItem.id.slice(0, 8)}`}
						</Text>
					</Link>
					{startedAt ? (
						<div className="text-kumo-subtle type-tedix-caption">
							<TimeWithTooltip iso={startedAt} now={now} prefix="Started" />
						</div>
					) : null}
				</div>
			</TableCell>
			<TableCell
				label="Last activity"
				className="whitespace-normal break-words align-top"
			>
				<div className="text-kumo-subtle type-tedix-caption">
					<TimeWithTooltip iso={observedAt} now={now} prefix="Checked in" />
				</div>
			</TableCell>
			<TableCell className="whitespace-normal align-top max-sm:hidden!" />
		</TableRow>
	);
}

function ComputerCard({
	group,
	currentRoutingRevision,
	attempts,
	running,
	quotaAttempts = [],
	now,
	workTitles,
	openRows,
	onToggleRow,
}: {
	group: RunnerMachineGroup;
	currentRoutingRevision?: number;
	attempts: readonly WorkAttemptProjection[];
	running: readonly WorkAttemptProjection[];
	quotaAttempts?: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
	openRows: ReadonlySet<string>;
	onToggleRow: (key: string) => void;
}) {
	const rows: ComputerAgentRow[] = computerAgentRows(group, running, now);
	const quotas = machineRunnerQuotas(group.runners, quotaAttempts, now);
	const runningDispatchers = group.runners.filter(
		(runner) => runner.running && runner.duty?.kind !== "task",
	);
	const routingRevisions = Array.from(
		new Set(
			(runningDispatchers.length > 0 ? runningDispatchers : group.runners)
				.map((runner) => runner.duty?.appliedRoutingRevision)
				.filter((revision) => revision !== undefined),
		),
	).sort((a, b) => a - b);
	const routingBehind =
		currentRoutingRevision !== undefined &&
		routingRevisions.some((revision) => revision < currentRoutingRevision);
	const counts = { working: 0, needsYou: 0, idle: 0, stopped: 0 };
	for (const row of rows) {
		const kind =
			row.kind === "session" ? "busy" : runnerStatus(row.lane, now).kind;
		if (kind === "busy" && !(row.kind === "lane" && row.unmatched))
			counts.working++;
		else if (kind === "needs_you") counts.needsYou++;
		else if (kind === "idle") counts.idle++;
		else if (kind === "stopped" || kind === "failed") counts.stopped++;
	}
	const summaryParts = [
		counts.working > 0 ? `${counts.working} working` : null,
		counts.needsYou > 0 ? `${counts.needsYou} waiting for you` : null,
		counts.idle > 0 ? `${counts.idle} idle` : null,
		counts.stopped > 0 ? `${counts.stopped} stopped` : null,
	].filter(Boolean);

	return (
		<LayerCard
			id={`computer-${group.reporterId}`}
			data-computer={group.reporterId}
		>
			<LayerCardSecondary className="grid gap-3">
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
						<Text
							as="h3"
							role="section"
							weight="semibold"
							tone="strong"
							className="break-words"
						>
							{group.machineName}
						</Text>
						{summaryParts.length > 0 ? (
							<Text role="caption" tone="secondary">
								{summaryParts.join(" · ")}
							</Text>
						) : null}
					</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						{group.cliVersion ? (
							<Text role="caption" tone="secondary">
								Tedix CLI {group.cliVersion}
							</Text>
						) : null}
						{routingRevisions.length > 0 ? (
							<Text role="caption" tone="secondary">
								{`Routing revision${routingRevisions.length === 1 ? "" : "s"} ${routingRevisions.join(", ")}`}
							</Text>
						) : null}
						{routingBehind ? (
							<Badge variant="warning">
								Routing out of date · current revision {currentRoutingRevision}
							</Badge>
						) : null}
					</div>
				</div>
				{quotas.size > 0 ? (
					<ul
						aria-label={`Plan use on ${group.machineName}`}
						className="m-0 grid list-none gap-x-6 gap-y-3 p-0 sm:grid-cols-2 xl:grid-cols-3"
					>
						{Array.from(quotas, ([provider, quota]) =>
							quota.windows.map((window) => {
								const label = `${runnerExecutorName(provider)} · ${window.name}`;
								return (
									<li key={`${provider}:${window.name}`} className="grid gap-1">
										{window.remainingPercent !== null ? (
											<Meter
												label={label}
												value={window.usedPercent ?? 0}
												customValue={`${window.remainingPercent}% left`}
											/>
										) : (
											<Text role="label">
												{label}: {window.detail}
											</Text>
										)}
										<Text as="p" role="caption" tone="secondary">
											{quota.planType ? `${quota.planType} plan` : null}
											{quota.planType && window.resetAt ? " · " : null}
											{window.resetAt ? (
												<TimeWithTooltip
													iso={window.resetAt}
													now={now}
													prefix={
														Date.parse(window.resetAt) > now
															? "resets"
															: "reset"
													}
												/>
											) : null}
										</Text>
									</li>
								);
							}),
						)}
					</ul>
				) : null}
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				<Table
					aria-label={`Agents on ${group.machineName}`}
					mobileLayout="stacked"
					className="w-full"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col">Agent</TableHead>
							<TableHead scope="col">Status</TableHead>
							<TableHead scope="col">Working on</TableHead>
							<TableHead scope="col">Last activity</TableHead>
							<TableHead scope="col">Today</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{rows.map((row) =>
							row.kind === "session" ? (
								<SessionRow
									key={row.key}
									name={row.name}
									session={row.session}
									now={now}
								/>
							) : (
								<RunnerRow
									key={row.key}
									lane={row.lane}
									name={row.name}
									unmatched={row.unmatched}
									attempts={attempts}
									now={now}
									workTitles={workTitles}
									open={openRows.has(row.key)}
									onToggle={() => onToggleRow(row.key)}
								/>
							),
						)}
					</TableBody>
				</Table>
			</LayerCardPrimary>
		</LayerCard>
	);
}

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

	const reports = (health.data?.data ?? []).filter(isAgentLane);
	const attempts = attemptsQuery.data?.data ?? [];
	const running = runningQuery.data?.data ?? [];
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

	if (health.isError) {
		return (
			<RunnersNowUnavailable
				retrying={health.isFetching}
				onRetry={() => void health.refetch()}
			/>
		);
	}
	if (health.isPending) return <WorkListSkeleton label="Loading computers" />;
	if (reports.length === 0) {
		return (
			<>
				<LinkedMacsSection now={now} />
				<Empty
					title="No computers yet"
					description="Set up the Tedix app on a computer so agents there can pick up Work for your organization."
					contents={<Link href="/install">Set up this computer</Link>}
				/>
			</>
		);
	}

	return (
		<TooltipProvider>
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
						description="Open the Tedix app on a computer to see its agents here."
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
