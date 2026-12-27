import { CaretDown, CaretRight } from "@phosphor-icons/react";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { Fragment, useId } from "react";
import { TimeWithTooltip, todayBadges } from "@/components/computers-badges";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { TableCell, TableRow } from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { RunnerDetailsPanel } from "@/components/runner-details-panel";
import type {
	HostedSession,
	UnmatchedLaneTasks,
} from "@/lib/computer-agent-rows";
import { summarizeRunnerSkips } from "@/lib/runner-skip-reasons";
import {
	type WorkAttemptProjection,
	formatNativeActivityShort,
	formatPhaseLabel,
	runnerStatus,
	runnerTodayOutcomes,
} from "@/lib/work-runners";

export function RunnerRow({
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
				<TableCell className="whitespace-normal align-top">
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
							className="-my-1 -ms-2 h-auto min-w-0 justify-start py-1 text-left font-normal! text-kumo-default type-tedix-body"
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
								const phase = formatPhaseLabel(work.phase);
								const showPhase = phase !== status.label;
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
											<Text
												as="span"
												truncate
												className="max-sm:whitespace-normal"
											>
												{work.title ?? `Work ${work.id.slice(0, 8)}`}
											</Text>
										</Link>
										{showPhase || stepLabel ? (
											<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-kumo-subtle type-tedix-caption">
												{showPhase ? <span>{phase}</span> : null}
												{work.nativeActivity && stepLabel ? (
													<TimeWithTooltip
														iso={work.nativeActivity.observedAt}
														now={now}
														prefix={stepLabel}
													/>
												) : null}
											</div>
										) : null}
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

export function SessionRow({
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
				<Text as="span" data-agent-name>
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
