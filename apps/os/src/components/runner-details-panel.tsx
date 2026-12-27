import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	TimeWithTooltip,
	attemptOutcomeBadge,
	skipBadgeVariant,
	type todayBadges,
} from "@/components/computers-badges";
import { Badge } from "@/components/kumo/badge";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";
import {
	formatSkipDetail,
	parseSkipReason,
	summarizeRunnerSkips,
} from "@/lib/runner-skip-reasons";
import {
	type WorkAttemptProjection,
	runnerRecentRuns,
} from "@/lib/work-runners";

export function RunnerDetailsPanel({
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
																prefix="Try again"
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
													prefix="Try again"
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
