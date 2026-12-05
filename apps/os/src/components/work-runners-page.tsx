import { formatPercentPoints } from "@/lib/format";
import {
	CaretDown,
	CaretRight,
	Info,
	Warning,
	WarningCircle,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { Fragment, useEffect, useId, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Banner } from "@/components/kumo/banner";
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
import {
	Page,
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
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
import {
	WorkListSkeleton,
	WorkPageHeader,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { dispatcherHealthQueryOptions, osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	formatNativeActivityShort,
	formatPhaseLabel,
	formatQuotaWindowBadge,
	formatSkipDetail,
	groupRunnerProblems,
	groupRunnersByMachine,
	hasAnyTodayOutcome,
	parseSkipReason,
	quotaBadgeVariant,
	type RunnerMachineGroup,
	type RunnerProblemGroup,
	runnerDisplayName,
	runnerQuotaSummary,
	runnerRecentRuns,
	runnerStatus,
	runnerTodayOutcomes,
	type SkipCategory,
	summarizeRunnerSkips,
	type WorkAttemptProjection,
} from "@/lib/work-runners";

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

function ProblemBanner({ problem }: { problem: RunnerProblemGroup }) {
	const icon =
		problem.variant === "error" ? (
			<WarningCircle aria-hidden size={18} weight="fill" />
		) : problem.variant === "alert" ? (
			<Warning aria-hidden size={18} weight="fill" />
		) : (
			<Info aria-hidden size={18} weight="fill" />
		);
	return (
		<Banner
			data-runner-problem={problem.id}
			variant={problem.variant}
			icon={icon}
			title={problem.title}
			description={problem.description}
			action={
				<Link href={problem.actionHref} className="shrink-0 font-medium">
					{problem.actionLabel}
				</Link>
			}
		/>
	);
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

function attemptOutcomeBadge(attempt: WorkAttemptProjection["attempt"]): {
	label: string;
	variant: "success" | "secondary" | "warning" | "error" | "info";
} {
	if (attempt.outcome === "succeeded") {
		return { label: "Succeeded", variant: "success" };
	}
	if (attempt.outcome === "landed_unverified") {
		return { label: "Landed, not verified", variant: "info" };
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
		return { label: "Running", variant: "success" };
	}
	return { label: attempt.runtimeState, variant: "secondary" };
}

function RunnerDetailsPanel({
	id,
	lane,
	attempts,
	now,
	workTitles,
}: {
	id: string;
	lane: DispatcherHealthReport;
	attempts: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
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
	const quota = runnerQuotaSummary(lane, attempts, now);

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
	const hasQuota = Boolean(quota && quota.windows.length > 0);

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
							24h {entry.runner}: {entry.held} held, {entry.supervisorKills}{" "}
							kills
						</Badge>
					))}
					{(lane.duty?.restartsLastHour ?? 0) > 0 ? (
						<Badge variant="warning">
							{lane.duty!.restartsLastHour} restarts in last hour
						</Badge>
					) : null}
				</div>
			) : null}

			{hasQuota && quota ? (
				<section
					aria-label={`Subscription headroom for ${runnerDisplayName(lane)}`}
					className="grid min-w-0 gap-2"
				>
					<div className="flex flex-wrap items-center gap-2">
						<Text as="h4" role="control" weight="semibold" tone="strong">
							Subscription headroom
						</Text>
						{quota.planType ? (
							<Badge variant="secondary">{quota.planType} plan</Badge>
						) : null}
					</div>
					<div className="grid min-w-0 gap-2 sm:grid-cols-2">
						{quota.windows.map((window) => (
							<Surface key={window.name} className="grid min-w-0 gap-1.5 p-2.5">
								{window.remainingPercent !== null ? (
									<Meter
										label={`${window.name} remaining`}
										value={window.remainingPercent}
									/>
								) : (
									<Text role="body" weight="medium">
										{formatQuotaWindowBadge(window)}
									</Text>
								)}
								<div className="flex flex-wrap items-center justify-between gap-2 text-kumo-subtle type-tedix-caption">
									{window.usedPercent !== null ? (
										<span className="tabular-nums">
											{formatPercentPoints(window.usedPercent)} used
											{window.detail ? ` · ${window.detail}` : ""}
										</span>
									) : window.detail ? (
										<span>{window.detail}</span>
									) : null}
									{window.resetAt ? (
										<TimeWithTooltip
											iso={window.resetAt}
											now={now}
											prefix={
												Date.parse(window.resetAt) > now ? "Resets" : "Reset"
											}
										/>
									) : null}
								</div>
							</Surface>
						))}
					</div>
				</section>
			) : null}

			{!hasSkips && !hasRuns && !hasQuota ? (
				<Empty appearance="inline">
					<EmptyHeader>
						<EmptyTitle>No skipped tasks or recent runs</EmptyTitle>
						<EmptyDescription>
							This runner has not recorded skipped tasks or finished runs yet.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			) : (
				<div className="grid min-w-0 gap-4 lg:grid-cols-2">
					{hasSkips ? (
						<section
							aria-label={`Skipped tasks for ${runnerDisplayName(lane)}`}
							className="grid min-w-0 content-start gap-2"
						>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Text as="h4" role="control" weight="semibold" tone="strong">
									Skipped tasks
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
														? "Held"
														: item.reason === "reply"
															? "Waiting on person"
															: item.reason}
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
							aria-label={`Recent runs for ${runnerDisplayName(lane)}`}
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
	attempts,
	now,
	workTitles,
	open,
	onToggle,
}: {
	lane: DispatcherHealthReport;
	attempts: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
	open: boolean;
	onToggle: () => void;
}) {
	const status = runnerStatus(lane, now);
	const detailsId = useId();
	const name = runnerDisplayName(lane);
	const activity = lane.duty?.activity;
	const current = activity?.current ?? [];
	const currentCount = activity?.currentCount ?? current.length;
	const extraCurrent = Math.max(0, currentCount - current.length);
	const hasCurrentTasks = current.length > 0 || extraCurrent > 0;

	const lastPickedUp = lane.lastAdmissionAt;
	const lastFinished = activity?.lastCompleted;
	const hasLastActivity = Boolean(lastPickedUp || lastFinished);

	const outcomes = runnerTodayOutcomes(lane, attempts, now);
	const hasOutcomes = hasAnyTodayOutcome(outcomes);

	const skipBadgeLabel = summarizeRunnerSkips(lane).rowBadgeLabel;
	const quota =
		status.kind === "stale" ? null : runnerQuotaSummary(lane, attempts, now);

	return (
		<Fragment>
			<TableRow data-runner-row={lane.lane} data-runner-state={status.kind}>
				<TableCell label="Runner" className="whitespace-normal align-top">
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
							<span className="truncate">{name}</span>
						</Button>
						{skipBadgeLabel ? (
							<Badge variant="secondary" className="shrink-0">
								{skipBadgeLabel}
							</Badge>
						) : null}
					</div>
				</TableCell>
				<TableCell label="Status" className="whitespace-normal align-top">
					<div className="grid justify-items-start gap-1.5">
						<div className="flex flex-wrap items-center gap-1.5">
							<Badge appearance="dot" variant={status.variant}>
								{status.label}
							</Badge>
							{quota?.planType ? (
								<Badge variant="outline">{quota.planType} plan</Badge>
							) : null}
						</div>
						{quota && quota.windows.length > 0 ? (
							<div data-runner-quota={lane.lane} className="grid gap-1">
								{quota.windows.map((window) => (
									<div
										key={window.name}
										className="flex flex-wrap items-center gap-1.5"
									>
										<Badge
											variant={quotaBadgeVariant(window.remainingPercent)}
											className="tabular-nums"
										>
											{formatQuotaWindowBadge(window)}
										</Badge>
										{window.resetAt ? (
											<span className="text-kumo-subtle type-tedix-caption">
												<TimeWithTooltip
													iso={window.resetAt}
													now={now}
													prefix={
														Date.parse(window.resetAt) > now
															? "resets"
															: "reset"
													}
												/>
											</span>
										) : null}
									</div>
								))}
							</div>
						) : null}
					</div>
				</TableCell>
				<TableCell
					label={hasCurrentTasks ? "Current tasks" : undefined}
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
							{outcomes.succeeded > 0 ? (
								<Badge variant="success">{outcomes.succeeded} succeeded</Badge>
							) : null}
							{outcomes.landedUnverified > 0 ? (
								<Badge variant="info">
									{outcomes.landedUnverified} landed, not verified
								</Badge>
							) : null}
							{outcomes.failed > 0 ? (
								<Badge variant="error">{outcomes.failed} failed</Badge>
							) : null}
							{outcomes.waitingOnPerson > 0 ? (
								<Badge variant="warning">
									{outcomes.waitingOnPerson} waiting on a person
								</Badge>
							) : null}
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
							lane={lane}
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

function MachineRunnersCard({
	group,
	attempts,
	now,
	workTitles,
	openRows,
	onToggleRow,
}: {
	group: RunnerMachineGroup;
	attempts: readonly WorkAttemptProjection[];
	now: number;
	workTitles: ReadonlyMap<string, string>;
	openRows: ReadonlySet<string>;
	onToggleRow: (key: string) => void;
}) {
	const summaryParts = [
		group.busyCount > 0 ? `${group.busyCount} busy` : null,
		group.idleCount > 0 ? `${group.idleCount} idle` : null,
		group.issueCount > 0 ? `${group.issueCount} needs attention` : null,
	].filter(Boolean);

	return (
		<LayerCard data-runner-machine={group.reporterId}>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<Text
						as="h3"
						role="section"
						weight="semibold"
						tone="strong"
						className="break-words"
					>
						{group.machineName}
					</Text>
					{group.cliVersion ? (
						<Badge variant="secondary">CLI {group.cliVersion}</Badge>
					) : null}
				</div>
				{summaryParts.length > 0 ? (
					<Text role="caption" tone="secondary">
						{summaryParts.join(" · ")}
					</Text>
				) : null}
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				<Table
					aria-label={`Runners on ${group.machineName}`}
					mobileLayout="stacked"
					className="w-full"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col">Runner</TableHead>
							<TableHead scope="col">Status</TableHead>
							<TableHead scope="col">Current tasks</TableHead>
							<TableHead scope="col">Last activity</TableHead>
							<TableHead scope="col">Today</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{group.runners.map((lane) => {
							const rowKey = `${lane.reporterId}:${lane.lane}`;
							return (
								<RunnerRow
									key={rowKey}
									lane={lane}
									attempts={attempts}
									now={now}
									workTitles={workTitles}
									open={openRows.has(rowKey)}
									onToggle={() => onToggleRow(rowKey)}
								/>
							);
						})}
					</TableBody>
				</Table>
			</LayerCardPrimary>
		</LayerCard>
	);
}

export function WorkRunnersPage() {
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		...workRefreshOptions,
		refetchInterval: 30_000,
	});
	const attemptsQuery = useQuery({
		...osQuery.workItems.listAttemptProjection.queryOptions({
			input: { includeLaneState: false, limit: 100 },
		}),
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

	const reports = health.data?.data ?? [];
	const attempts = attemptsQuery.data?.data ?? [];
	const problems = groupRunnerProblems(reports, now);
	const { active, historical } = groupRunnersByMachine(reports, now);

	// Build a lookup of Work Item titles from attempts + activity lists so skipped tasks show real titles when known.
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
			<Page width="full">
				<WorkPageHeader
					title="Runners"
					description="Local runners picking up Work, what they are doing now, and what blocks them."
				/>

				{health.isError ? (
					<WorkReadFailure
						title="Runner observations unavailable"
						error={health.error}
						onRetry={() => health.refetch()}
						retrying={health.isFetching}
					/>
				) : health.isPending ? (
					<WorkListSkeleton label="Loading runners" />
				) : reports.length === 0 ? (
					<Empty appearance="quiet">
						<EmptyHeader>
							<EmptyTitle>No runners connected yet</EmptyTitle>
							<EmptyDescription>
								No computer is running tasks for this organization yet.{" "}
								<Link href="/install">Set up this computer</Link> and its
								runners appear here.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<>
						{problems.length > 0 ? (
							<PageSection aria-label="Runner problems">
								{problems.map((problem) => (
									<ProblemBanner key={problem.id} problem={problem} />
								))}
							</PageSection>
						) : null}

						<PageSection aria-labelledby="active-runners-title">
							<SectionHeader>
								<SectionHeading>
									<SectionTitle id="active-runners-title">
										Active machines
									</SectionTitle>
								</SectionHeading>
							</SectionHeader>
							{active.length === 0 ? (
								<Text as="p" tone="secondary">
									No machines have reported recently.
								</Text>
							) : null}
							{active.map((group) => (
								<MachineRunnersCard
									key={group.reporterId}
									group={group}
									attempts={attempts}
									now={now}
									workTitles={workTitles}
									openRows={openRows}
									onToggleRow={toggleRow}
								/>
							))}
						</PageSection>

						{historical.length > 0 ? (
							<Collapsible className="min-w-0">
								<CollapsibleDefaultTrigger>
									Historical runners (
									{historical.reduce(
										(total, group) => total + group.runners.length,
										0,
									)}
									)
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<PageSection
										aria-label="Historical machines"
										className="mt-3"
									>
										{historical.map((group) => (
											<MachineRunnersCard
												key={`historical-${group.reporterId}`}
												group={group}
												attempts={attempts}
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
					</>
				)}
			</Page>
		</TooltipProvider>
	);
}
