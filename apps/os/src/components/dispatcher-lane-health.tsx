import { SectionTitle } from "@/components/kumo/page";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import type {
	DispatcherHealthReport,
	NativeProviderActivity,
	SupervisorActivity,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { useEffect, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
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
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "./work-surface-primitives";
import { dispatcherHealthQueryOptions } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	formatQuotaWindowBadge,
	quotaBadgeVariant,
	runnerQuotaSummary,
} from "@/lib/work-runners";
import { OS_COPY } from "@/shared/os-copy";
import { isStaleReport, OrganizationMachines } from "./organization-machines";

function skipReasonSummary(reason: string): string {
	if (reason.startsWith("Needs the owner:")) return "Waiting for the owner";
	if (
		/requires (?:its owner or steward|a current active organization owner or admin membership)/i.test(
			reason,
		)
	)
		return "Owner permission required";
	if (
		/waiting for (?:owner )?approval|approval_blocked|Missing approval risk:/i.test(
			reason,
		)
	)
		return "Approval required";
	if (
		/tool policy could not be verified|access could not be verified|mcp_access_revalidation_required/i.test(
			reason,
		)
	)
		return "Access could not be verified";
	if (
		reason.startsWith(
			"This Work revision has a retained receipt or retry deadline",
		)
	)
		return "Earlier run or retry recorded";
	return "See the reported details";
}

export function DispatcherLaneHealth({
	machineOrganizationId,
}: {
	machineOrganizationId?: string;
}) {
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		refetchInterval: 30_000,
	});
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, []);
	const localRunners = (
		<section aria-label="Local runners" className="grid gap-3">
			<div>
				<SectionTitle>Local runners</SectionTitle>
				<Text tone="secondary">
					The runners on your team's computers that pick up Work: what each is
					doing now and what it last finished. Refreshes every 30 seconds. A
					runner that has not reported for a while shows as unknown.
				</Text>
			</div>
			{health.isError ? (
				<WorkReadFailure
					title="Runner observations unavailable"
					error={health.error}
					onRetry={() => health.refetch()}
					retrying={health.isFetching}
				/>
			) : null}
			{health.isPending ? (
				<WorkListSkeleton label="Loading local runners" />
			) : null}
			{health.data?.data.length === 0 ? (
				<WorkEmpty
					title="No computers set up yet"
					description={
						<>
							No computer is set up to run tasks for this organization yet.{" "}
							<Link href="/install">Set up this computer</Link> and it appears
							here.
						</>
					}
				/>
			) : null}
			{health.data &&
			health.data.data.length > 0 &&
			health.data.data.every((lane) => isStaleReport(lane, now)) ? (
				<Text tone="secondary">
					No recent runner reports. Current runner status is unknown.
				</Text>
			) : null}
			{[false, true].map((historical) => {
				const machines = [
					...new Set(health.data?.data.map((lane) => lane.reporterId)),
				].filter(
					(machine) =>
						health.data?.data
							.filter((lane) => lane.reporterId === machine)
							.every((lane) => isStaleReport(lane, now)) === historical,
				);
				if (!machines.length) return null;
				const tables = (
					<div className="grid min-w-0 gap-4">
						{machines.map((machine) => (
							<section
								key={machine}
								aria-label={`Machine ${machine}`}
								className="grid min-w-0 gap-2"
							>
								{(() => {
									const machineName = health.data?.data.find(
										(lane) => lane.reporterId === machine && lane.machineName,
									)?.machineName;
									return (
										<div className="grid gap-0.5">
											<Text
												as="h3"
												role="section"
												weight="semibold"
												tone="strong"
												className="break-all"
											>
												{machineName ?? machine}
											</Text>
											{machineName && machineName !== machine ? (
												<Text
													role="caption"
													tone="secondary"
													className="break-all"
												>
													Reporter {machine}
												</Text>
											) : null}
										</div>
									);
								})()}
								<Table
									aria-label={`Duties on ${machine}`}
									mobileLayout="stacked"
									className="w-full table-fixed"
								>
									<TableHeader>
										<TableRow>
											{OS_COPY.supervisorDutyColumns.map((label) => (
												<TableHead key={label} scope="col">
													{label}
												</TableHead>
											))}
										</TableRow>
									</TableHeader>
									<TableBody>
										{health.data?.data
											.filter((lane) => lane.reporterId === machine)
											.map((lane) => (
												<DutyRow
													key={`${lane.reporterId}:${lane.executor}:${lane.lane}`}
													lane={lane}
													now={now}
												/>
											))}
									</TableBody>
								</Table>
							</section>
						))}
					</div>
				);
				return historical ? (
					<Collapsible key="historical" className="min-w-0">
						<CollapsibleDefaultTrigger>
							Historical machines ({machines.length})
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							{tables}
						</CollapsibleDefaultContent>
					</Collapsible>
				) : (
					<div key="current" className="min-w-0">
						{tables}
					</div>
				);
			})}
		</section>
	);
	return (
		<>
			{localRunners}
			{machineOrganizationId ? (
				<OrganizationMachines
					organizationId={machineOrganizationId}
					reports={health.data?.data ?? []}
					now={now}
				/>
			) : null}
		</>
	);
}

function WorkLink({
	work,
}: {
	work: { id: string; title?: string; priority?: string };
}) {
	return (
		<Link
			href={`/work/items/${work.id}`}
			variant="record"
			title={work.title ?? "Open task"}
			className="min-w-0 max-w-full"
		>
			<Text as="span" truncate>
				{work.title ?? "Open task"}
				{work.priority ? ` · ${work.priority}` : ""}
			</Text>
		</Link>
	);
}

export function nativeActivityLabel(
	activity: NativeProviderActivity,
	now: number,
): string {
	const elapsed = relativeTime(activity.observedAt, new Date(now));
	switch (activity.state) {
		case "tool_pending":
			return activity.tool
				? `Tool call pending: ${activity.tool} · ${elapsed}`
				: `Tool call pending · ${elapsed}`;
		case "tool_running":
			return activity.tool
				? `Tool running: ${activity.tool} · ${elapsed}`
				: `Tool running · ${elapsed}`;
		case "approval_wait":
			return `Waiting for tool approval · ${elapsed}`;
		case "provider_stall_warning":
			return `Possible provider stall; monitoring · ${elapsed}`;
		case "provider_stall_stopped":
			return `Turn stopped after a stall · ${elapsed}`;
		case "provider_stalled":
			return `Provider stall detected; fresh recovery scheduled · ${elapsed}`;
		case "provider_waiting":
		case "provider_progress":
			return now - Date.parse(activity.observedAt) >= 2 * 60_000
				? `No provider progress for ${elapsed}; dispatcher heartbeat is separate`
				: `Provider progress ${elapsed}`;
	}
}

function WorkActivity({
	activity,
	stale,
	now,
}: {
	activity?: SupervisorActivity;
	stale: boolean;
	now: number;
}) {
	if (stale) return <Text>Task activity unknown</Text>;
	if (!activity) return <Text>Task activity not reported</Text>;
	return (
		<div className="grid min-w-0 grid-cols-1 gap-2">
			{activity.current.length ? (
				activity.current.map((work) => (
					<div key={work.id} className="grid gap-1">
						<WorkLink work={work} />
						{work.nativeActivity ? (
							<Text tone="secondary">
								{nativeActivityLabel(work.nativeActivity, now)}
							</Text>
						) : (
							<Text tone="secondary">Provider progress not reported</Text>
						)}
					</div>
				))
			) : (
				<Text>
					{activity.currentCount
						? "Task details unavailable"
						: "No active task reported"}
				</Text>
			)}
			{activity.currentCount > activity.current.length ? (
				<Text tone="secondary">
					{activity.currentCount - activity.current.length} more tasks reported
				</Text>
			) : null}
			<div>
				<Text tone="secondary">Last completed</Text>
				{activity.lastCompleted ? (
					<>
						<WorkLink work={activity.lastCompleted} />
						<Text>
							<time
								dateTime={activity.lastCompleted.completedAt}
								title={absoluteTime(activity.lastCompleted.completedAt)}
							>
								{relativeTime(
									activity.lastCompleted.completedAt,
									new Date(now),
								)}
							</time>
						</Text>
					</>
				) : (
					<Text>Not reported</Text>
				)}
			</div>
		</div>
	);
}

const WAIT_LABELS = {
	retry: "Retry scheduled",
	confirmation: "Checking admission",
	reply: "Waiting for a reply",
	completion: "Confirming completion",
	held: "Held for review",
};

export function DutyQuotaHeadroom({
	lane,
	now,
}: {
	lane: DispatcherHealthReport;
	now: number;
}) {
	const quota = runnerQuotaSummary(lane, [], now);
	if (!quota) return null;
	return (
		<div data-lane-quota={lane.lane} className="grid gap-1">
			{quota.planType ? (
				<Badge variant="outline">{quota.planType} plan</Badge>
			) : null}
			{quota.windows.map((window) => (
				<div key={window.name} className="flex flex-wrap items-center gap-1.5">
					<Badge
						variant={quotaBadgeVariant(window.remainingPercent)}
						className="tabular-nums"
					>
						{formatQuotaWindowBadge(window)}
					</Badge>
					{window.resetAt ? (
						<Text as="span" role="caption" tone="secondary">
							{Date.parse(window.resetAt) > now ? "resets" : "reset"}{" "}
							<time
								dateTime={window.resetAt}
								title={absoluteTime(window.resetAt)}
							>
								{relativeTime(window.resetAt, new Date(now))}
							</time>
						</Text>
					) : null}
				</div>
			))}
		</div>
	);
}

function DutyRow({ lane, now }: { lane: DispatcherHealthReport; now: number }) {
	const stale = isStaleReport(lane, now);
	const duty = lane.duty;
	const lead =
		duty?.kind === "task" || (!duty && lane.lane === "supervisor-lead");
	const activity = duty?.activity;
	const taskState = activity?.current.some((work) => work.phase === "working")
		? "Working"
		: activity?.current.some((work) => work.phase === "finishing")
			? "Finishing"
			: activity?.current.length
				? "Starting"
				: activity?.currentCount
					? "Activity unknown"
					: "Ready";
	const nextAt = duty?.retryAt ?? (lane.running ? activity?.nextCheckAt : null);
	const observedAt = duty?.observedAt ?? lane.observedAt;
	const state = stale
		? "Unknown · stale"
		: duty?.kind === "service" && duty.state === "running" && !lane.running
			? "Stopped"
			: duty
				? {
						running: lead ? "Check running" : activity ? taskState : "Running",
						waiting: lead ? "Waiting for next check" : "Restart scheduled",
						stopped: "Stopped",
						failed: "Needs attention",
						unknown: "Unknown",
					}[duty.state]
				: lead
					? "Last pass reported"
					: lane.running
						? "Running"
						: "Stopped";
	return (
		<TableRow data-lane-state={state}>
			<TableCell
				label="Duty"
				className="whitespace-normal break-words align-top"
			>
				<span className="font-medium">
					{lead ? `Scheduled check · ${lane.executor}` : lane.executor}
				</span>
				<Text
					role="caption"
					tone="secondary"
					truncate
					title={lead ? "Scheduled task" : `Runner: ${lane.lane}`}
				>
					{lead ? "Scheduled task" : `Runner: ${lane.lane}`}
				</Text>
			</TableCell>
			<TableCell label="State" className="whitespace-normal align-top">
				<div className="grid justify-items-start gap-1.5">
					<Badge
						variant={
							stale ||
							(duty
								? ["failed", "stopped", "unknown"].includes(duty.state)
								: !lane.running)
								? "warning"
								: "secondary"
						}
					>
						{state}
					</Badge>
					{!stale ? <DutyQuotaHeadroom lane={lane} now={now} /> : null}
				</div>
			</TableCell>
			<TableCell
				label="Work"
				className="whitespace-normal break-words align-top"
			>
				<WorkActivity activity={activity} stale={stale} now={now} />
			</TableCell>
			<TableCell label="Last observed" className="whitespace-normal align-top">
				<time dateTime={observedAt} title={absoluteTime(observedAt)}>
					{relativeTime(observedAt, new Date(now))}
				</time>
				{stale ? <Text tone="secondary">Historical report</Text> : null}
			</TableCell>
			<TableCell
				label="Next step"
				className="whitespace-normal break-words align-top"
			>
				{stale || duty?.lastProblem ? (
					<Text>{stale ? "Current problem unknown" : duty?.lastProblem}</Text>
				) : null}
				{!stale ? (
					<div className="grid min-w-0 grid-cols-1 gap-2">
						{activity?.waiting.map((work) => (
							<div key={work.id}>
								<WorkLink work={work} />
								<Text>{WAIT_LABELS[work.reason]}</Text>
								{work.retryAt ? (
									<Text>
										{Date.parse(work.retryAt) <= now
											? "Retry or check due"
											: "Scheduled"}
										:{" "}
										<time dateTime={work.retryAt}>
											{absoluteTime(work.retryAt)}
										</time>
									</Text>
								) : null}
							</div>
						))}
						<Text>
							{nextAt ? (
								<>
									{Date.parse(nextAt) <= now ? "Check due" : "Next check"}:{" "}
									<time dateTime={nextAt}>{absoluteTime(nextAt)}</time>
								</>
							) : (
								"Next check not reported"
							)}
						</Text>
					</div>
				) : null}
				<Collapsible className="min-w-0 break-words" data-lane-details>
					<CollapsibleDefaultTrigger>
						History and details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="grid gap-2">
							{stale ? (
								<Text>
									Historical runner observation. Current state is unknown.
								</Text>
							) : null}
							{lead ? (
								<Text>Current pass: {duty ? state : "Not reported"}</Text>
							) : activity ? (
								<Text>
									{activity.currentCount} in progress
									{stale ? " at last observation" : ""}
								</Text>
							) : null}
							<Text tone="secondary">
								Received {absoluteTime(lane.reportedAt)}
							</Text>
							<Text>
								Last task picked up:{" "}
								{lane.lastAdmissionAt
									? absoluteTime(lane.lastAdmissionAt)
									: "Not observed"}
							</Text>
							{lane.topReason ? (
								<div>
									<Text>
										{lead
											? "Last pass result"
											: "Most reported problem (30 min)"}
										:{" "}
										{lead
											? lane.topReason.reason
											: skipReasonSummary(lane.topReason.reason)}
										{!lead && ` · ${lane.topReason.count} observations`}
									</Text>
									{!lead ? <Text>{lane.topReason.reason}</Text> : null}
								</div>
							) : (
								<Text>
									{lead
										? "Last pass result: Not reported"
										: "No repeated problem reported in the last 30 minutes."}
								</Text>
							)}
							{duty ? (
								<>
									<Text>
										Last started:{" "}
										{duty.lastRunAt
											? absoluteTime(duty.lastRunAt)
											: "Not observed"}
									</Text>
									<Text>
										Last exit:{" "}
										{duty.lastExitAt
											? `${absoluteTime(duty.lastExitAt)} · code ${duty.lastExitCode ?? "unavailable"}`
											: "Not observed"}
									</Text>
									<Text>
										Recorded restarts (last hour): {duty.restartsLastHour}
									</Text>
									<Text>
										Next {lead ? "check" : "retry"}:{" "}
										{duty.retryAt ? absoluteTime(duty.retryAt) : "Not reported"}
									</Text>
									{duty.lastProblem ? (
										<Text>Last problem: {duty.lastProblem}</Text>
									) : null}
								</>
							) : (
								<Text tone="secondary">Restart history: Not reported</Text>
							)}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			</TableCell>
		</TableRow>
	);
}
