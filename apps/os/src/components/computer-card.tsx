import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { TimeWithTooltip, plural } from "@/components/computers-badges";
import { Badge } from "@/components/kumo/badge";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Meter } from "@/components/kumo/meter";
import {
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { RunnerRow, SessionRow } from "@/components/runner-row";
import {
	type ComputerAgentRow,
	computerAgentRows,
} from "@/lib/computer-agent-rows";
import { runnerExecutorName } from "@/lib/runner-names";
import { machineRunnerQuotas } from "@/lib/runner-quota";
import {
	type RunnerMachineGroup,
	type WorkAttemptProjection,
	laneTaskCount,
	runnerStatus,
} from "@/lib/work-runners";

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

export function ComputerCard({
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
			runningDispatchers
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
			<LayerCardSecondary className="grid gap-3 py-3">
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
						<Text
							as="h3"
							role="body"
							weight="medium"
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
								{`Routing rules version${routingRevisions.length === 1 ? "" : "s"} ${routingRevisions.join(", ")}`}
							</Text>
						) : null}
						{routingBehind ? (
							<Badge variant="warning">
								Routing rules out of date · current version{" "}
								{currentRoutingRevision}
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
												value={
													window.usedPercent ?? 100 - window.remainingPercent
												}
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
