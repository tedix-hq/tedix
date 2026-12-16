import { PageShell } from "@/components/kumo/page-shell";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import {
	DISPATCHER_HEALTH_REPORT_INTERVAL_MS,
	type DispatcherHealthReport,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import { RoutingScoreSchema } from "@tedix/api-contract/schemas/routing-mode";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { runnerProblemDetail } from "@tedix/api-contract/utils/runner-problem";
import type { z } from "zod";
import { osSupervisorStream } from "@/lib/api";
import {
	formatNumber,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import {
	plainRoutingText,
	routingDeciderName,
} from "@/lib/routing-decider-names";
import { groupRunnerProblems } from "@/lib/runner-skip-reasons";
import { isAgentLane } from "@/lib/computer-agent-rows";
import { absoluteTime, formatDurationMs } from "@/lib/time";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import {
	TEDIX_DESKTOP_DOWNLOAD_URL,
	TEDIX_SUPERVISE_SETUP_URL,
} from "@/lib/public-links-config";
import { useNow } from "@/lib/use-now";
import { Badge } from "./kumo/badge";
import { Button } from "./kumo/button";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import { Empty } from "./kumo/empty";
import { Link } from "./kumo/link";
import { ListSkeleton } from "./list-skeleton";
import { MetricGrid, MetricItem } from "./kumo/metric-grid";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "./kumo/table";
import { ProblemBanner } from "./runner-problem-banner";
import { RunnerThroughputPanel } from "./runner-throughput-panel";
import { Text } from "./kumo/text";
import { Tooltip, TooltipContent, TooltipTrigger } from "./kumo/tooltip";

const EVENT_PAGE = 40;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MISSING_CLI_REPORT = Symbol();
const MISSING_CLI_REPORT_TOOLTIP =
	"this machine runs an older CLI that does not report this";

type HostAgentEvent = {
	id: string;
	at: string;
	label: string;
	description: string;
	workItemId?: string;
};

function groupRecentEvents(events: HostAgentEvent[]) {
	const groups: {
		event: HostAgentEvent;
		oldestAt: string;
		count: number;
		workItemIds: Set<string>;
	}[] = [];
	for (const event of events) {
		const previous = groups.at(-1);
		if (
			previous?.event.label === event.label &&
			previous.event.description === event.description
		) {
			previous.oldestAt = event.at;
			previous.count++;
			if (event.workItemId) previous.workItemIds.add(event.workItemId);
		} else {
			groups.push({
				event,
				oldestAt: event.at,
				count: 1,
				workItemIds: new Set(event.workItemId ? [event.workItemId] : []),
			});
		}
	}
	return groups;
}

function memory(bytes: number | undefined) {
	return bytes === undefined
		? null
		: `${formatNumber(bytes / 1024 ** 3, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GiB`;
}

function resetsIn(iso: string, now: number) {
	const ahead = Math.max(0, Date.parse(iso) - now);
	if (ahead < HOUR_MS)
		return `in ${formatNumber(Math.max(1, Math.round(ahead / MINUTE_MS)))} min`;
	if (ahead < DAY_MS)
		return `in ${formatNumber(Math.round(ahead / HOUR_MS))} h`;
	return `in ${formatNumber(Math.round(ahead / DAY_MS))} d`;
}

function useHostAgentUpdates(refresh: () => Promise<unknown>) {
	const [state, setState] = useState<"connecting" | "live" | "reconnecting">(
		"connecting",
	);
	const refreshQueries = useEffectEvent(refresh);
	useEffect(() => {
		const stop = new AbortController();
		let refreshPending = false;
		let refreshTimer: ReturnType<typeof setTimeout> | undefined;
		let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
		let refreshing = false;
		function scheduleRefresh() {
			refreshPending = true;
			if (refreshTimer || refreshing || stop.signal.aborted) return;
			refreshTimer = setTimeout(async () => {
				refreshTimer = undefined;
				refreshPending = false;
				refreshing = true;
				try {
					await refreshQueries();
				} finally {
					refreshing = false;
					if (refreshPending) scheduleRefresh();
				}
			}, 600);
		}
		void (async () => {
			let retry = 1_000;
			while (!stop.signal.aborted) {
				try {
					const stream = await osSupervisorStream(undefined, {
						signal: AbortSignal.any([
							stop.signal,
							AbortSignal.timeout(140_000),
						]),
					});
					for await (const event of stream) {
						if (stop.signal.aborted) break;
						retry = 1_000;
						setState("live");
						if (event !== "heartbeat") scheduleRefresh();
					}
				} catch {
					// The last fetched data remains visible while reconnecting.
				}
				if (stop.signal.aborted) break;
				setState("reconnecting");
				await new Promise<void>((resolve) => {
					const wake = () => {
						stop.signal.removeEventListener("abort", wake);
						resolve();
					};
					reconnectTimer = setTimeout(wake, retry);
					stop.signal.addEventListener("abort", wake, { once: true });
				});
				retry = Math.min(20_000, retry * 2);
			}
		})();
		return () => {
			stop.abort();
			clearTimeout(refreshTimer);
			clearTimeout(reconnectTimer);
		};
	}, []);
	return state;
}

type TableSectionRow = {
	id: string;
	cells: (ReactNode | typeof MISSING_CLI_REPORT)[];
};

function TableSection({
	title,
	columns,
	rows,
	empty,
	pending,
}: {
	title: string;
	columns: string[];
	rows: TableSectionRow[];
	empty?: string;
	pending?: boolean;
}) {
	return (
		<Card className="min-w-0">
			<CardHeader>
				<CardTitle>{title}</CardTitle>
			</CardHeader>
			<CardContent>
				{pending && !rows.length ? (
					<ListSkeleton rows={3} rowClassName="h-10" />
				) : rows.length ? (
					<Table aria-label={title} mobileLayout="stacked" scrollLabel={title}>
						<TableHeader>
							<TableRow>
								{columns.map((column) => (
									<TableHead key={column}>{column}</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row) => (
								<TableRow key={row.id}>
									{row.cells.map((cell, index) => (
										<TableCell
											key={columns[index]}
											label={columns[index]}
											className="whitespace-normal"
											title={
												cell === MISSING_CLI_REPORT
													? MISSING_CLI_REPORT_TOOLTIP
													: undefined
											}
										>
											{cell === MISSING_CLI_REPORT ? null : cell}
										</TableCell>
									))}
								</TableRow>
							))}
						</TableBody>
					</Table>
				) : empty ? (
					<Text tone="secondary">{empty}</Text>
				) : null}
			</CardContent>
		</Card>
	);
}

function attemptPlacement(attempt: z.infer<typeof WorkAttemptSchema>) {
	const routing = isRecord(attempt.metadata.routing)
		? attempt.metadata.routing
		: {};
	const choice = isRecord(routing.clef) ? routing.clef : {};
	const answer = isRecord(choice.modelRecommendation)
		? choice.modelRecommendation
		: choice;
	const executor =
		typeof routing.executor === "string" ? routing.executor : null;
	const provider =
		typeof routing.modelProvider === "string" ? routing.modelProvider : null;
	const model =
		typeof routing.model === "string" && routing.model
			? routing.model
			: typeof routing.configuredModel === "string"
				? routing.configuredModel
				: null;
	const pick =
		isRecord(choice.selected) &&
		choice.selected.executor === executor &&
		choice.selected.model === routing.configuredModel
			? choice.selected
			: null;
	const decider = routing.decider ?? pick?.decider;
	const score = RoutingScoreSchema.safeParse(answer.scoring).data;
	const measured = score?.choices.find(
		(candidate) => candidate.key === score.chosen && candidate.measured,
	);
	const confidence = answer.selectionConfidence ?? answer.confidence;
	const estimate =
		pick && measured
			? `${formatPercent(measured.expectedSuccess, 0)} estimated success`
			: pick &&
				  typeof confidence === "number" &&
				  confidence >= 0 &&
				  confidence <= 1
				? `${formatPercent(confidence, 0)} confidence`
				: null;
	return {
		executor,
		provider,
		model,
		decider: decider === "Clef" || decider === "Jev" ? decider : null,
		estimate,
		machine:
			typeof attempt.metadata.machineName === "string"
				? attempt.metadata.machineName
				: null,
		reporterId:
			typeof attempt.metadata.machineReporterId === "string"
				? attempt.metadata.machineReporterId
				: null,
	};
}

function useNewestStep(workItemId: string, attemptId: string) {
	return useQuery({
		...osQuery.workItems.listAttemptSteps.queryOptions({
			input: { id: workItemId, attemptId, mode: "snapshot", limit: 1 },
		}),
		select: (run) => run.steps.at(-1) ?? null,
		refetchInterval: 15_000,
	});
}

function RunStatusBadge({
	workItemId,
	attemptId,
}: {
	workItemId: string;
	attemptId: string;
}) {
	const step = useNewestStep(workItemId, attemptId).data;
	if (step?.kind === "question") {
		return <Badge variant="warning">Needs you</Badge>;
	}
	if (step?.kind === "error") {
		return <Badge variant="error">Error</Badge>;
	}
	return <Badge variant="success">Running</Badge>;
}

function RunActivity({
	workItemId,
	attemptId,
}: {
	workItemId: string;
	attemptId: string;
}) {
	const { data: step, isPending } = useNewestStep(workItemId, attemptId);
	if (!step) return <>{isPending ? "…" : "—"}</>;
	return (
		<span className="block max-w-80 truncate" title={step.text}>
			{step.text}
		</span>
	);
}

const pauseLabels = {
	budget: "Quota pause",
	auth: "Sign-in pause",
	preparation: "Setup pause",
	"fast-failures": "Fast-failure pause",
};

function reporting(reports: DispatcherHealthReport[], now: number) {
	return reports.filter(
		(report) =>
			!report.stale &&
			now - Date.parse(report.reportedAt) <= report.staleAfterSeconds * 1000,
	);
}

export function HostAgentApp({ dailyGoal }: { dailyGoal: number }) {
	useOsFormattingPreferences();
	const now = useNow(true, 5_000);
	const [eventLimit, setEventLimit] = useState(EVENT_PAGE);
	const [eventType, setEventType] = useState<string | null>(null);
	const day = new Date(now);
	day.setHours(0, 0, 0, 0);
	const health = useQuery(dispatcherHealthQueryOptions());
	const runs = useQuery(
		osQuery.workItems.listAttemptProjection.queryOptions({
			input: {
				runtimeStates: ["running"],
				includeLaneState: false,
				limit: 100,
			},
		}),
	);
	const backlog = useQuery(
		osQuery.workItems.list.queryOptions({
			input: { disposition: "accepted", limit: 1, offset: 0 },
		}),
	);
	const questions = useQuery(
		osQuery.workInteractions.listInbox.queryOptions({
			input: { states: ["open"], limit: 100 },
		}),
	);
	const approvals = useQuery(
		osQuery.workApprovals.listInbox.queryOptions({
			input: { statuses: ["pending"], limit: 100 },
		}),
	);
	const activity = useQuery(
		osQuery.dispatcherHealth.getSupervisorActivity.queryOptions({
			input: { since: day.toISOString() },
		}),
	);
	const landings = useQuery(
		osQuery.workItems.listActivity.queryOptions({
			input: { eventTypes: ["work.landed"], limit: 30 },
		}),
	);
	const queries = [
		health,
		runs,
		backlog,
		questions,
		approvals,
		activity,
		landings,
	];
	const live = useHostAgentUpdates(() =>
		Promise.all(
			queries.map((query) => query.refetch({ cancelRefetch: false })),
		),
	);

	const active = (runs.data?.data ?? [])
		.filter(
			({ attempt }) =>
				!attempt.expiresAt || Date.parse(attempt.expiresAt) > now,
		)
		.map(({ workItem, attempt }) => ({
			workItem,
			attempt,
			...attemptPlacement(attempt),
		}));
	const runningAccepted = new Set(
		active
			.filter(({ workItem }) => workItem.disposition === "accepted")
			.map(({ workItem }) => workItem.id),
	);
	const problems = groupRunnerProblems(
		(health.data?.data ?? []).filter(isAgentLane),
		now,
	);
	const reports = reporting(health.data?.data ?? [], now);
	const liveReports = new Set(reports);
	const machines = new Map<string, DispatcherHealthReport[]>();
	for (const report of health.data?.data ?? []) {
		const rows = machines.get(report.reporterId) ?? [];
		rows.push(report);
		machines.set(report.reporterId, rows);
	}
	const events: HostAgentEvent[] = [];
	const throughputMachines: { name: string; lastSeen: string }[] = [];
	const machinesRows = [...machines].map<TableSectionRow>(([id, rows]) => {
		const sorted = rows.sort((a, b) =>
			b.reportedAt.localeCompare(a.reportedAt),
		);
		const name =
			sorted.find(({ machineName }) => machineName)?.machineName ?? id;
		const cliVersion = sorted.find(({ cliVersion }) => cliVersion)?.cliVersion;
		const latest = sorted[0]!;
		const lastReport = latest.reportedAt;
		const age = now - Date.parse(lastReport);
		const offlineAfter = Math.max(
			2 * DISPATCHER_HEALTH_REPORT_INTERVAL_MS,
			latest.staleAfterSeconds * 1_000,
		);
		const [status, variant] =
			age >= offlineAfter
				? (["Offline", "secondary"] as const)
				: age >= DISPATCHER_HEALTH_REPORT_INTERVAL_MS
					? (["Stale", "warning"] as const)
					: (["Online", "success"] as const);
		const writeEnabled = sorted.find(
			({ machineWriteEnabled }) => typeof machineWriteEnabled === "boolean",
		)?.machineWriteEnabled;
		const fresh = sorted.filter((report) => liveReports.has(report));
		if (fresh[0]) {
			throughputMachines.push({ name, lastSeen: fresh[0].reportedAt });
		}
		const machine = fresh.find(
			(report) => report.running && report.duty?.admission,
		)?.duty?.admission;
		const lanes = fresh.filter(
			(report) =>
				report.duty?.kind === "service" && report.executor !== "supervisor",
		);
		for (const report of lanes) {
			for (const stamp of report.duty?.recentRestarts ?? []) {
				events.push({
					id: `restart:${id}:${report.lane}:${stamp}`,
					at: stamp,
					label: "Runner restarted",
					description: `${report.executor} on ${name}`,
				});
			}
			for (const pause of report.duty?.providerPauses ?? []) {
				events.push({
					id: `pause:${id}:${report.lane}:${pause.provider}:${pause.executor}:${pause.startedAt}`,
					at: pause.startedAt,
					label: pauseLabels[pause.kind],
					description: `${pause.provider} on ${name} · until ${absoluteTime(pause.until)}`,
				});
			}
		}
		const laneHolds = [
			...new Set(
				lanes.flatMap((report) =>
					report.running && report.duty?.dispatcherHoldReason
						? [report.duty.dispatcherHoldReason]
						: [],
				),
			),
		];
		return {
			id,
			cells: [
				<Tooltip>
					<TooltipTrigger
						render={<span tabIndex={0} className="inline-block" />}
					>
						<Badge variant={variant}>{status}</Badge>
					</TooltipTrigger>
					<TooltipContent>
						Last report <time dateTime={lastReport}>{lastReport}</time>
					</TooltipContent>
				</Tooltip>,
				name,
				lanes.length
					? `${lanes.filter((lane) => lane.running).length}/${lanes.length} runners running`
					: "No runner has reported recently",
				cliVersion ?? MISSING_CLI_REPORT,
				<time dateTime={lastReport}>{absoluteTime(lastReport)}</time>,
				writeEnabled == null ? MISSING_CLI_REPORT : writeEnabled ? "On" : "Off",
				memory(machine?.availableMemoryBytes),
				memory(machine?.minAvailableMemoryBytes),
				machine?.holdReason || laneHolds.length ? (
					<div className="grid gap-1">
						<Badge variant="warning">New runs paused</Badge>
						{[...new Set([machine?.holdReason, ...laneHolds])]
							.filter((reason): reason is string => Boolean(reason))
							.map((reason) => (
								<span key={reason}>{runnerProblemDetail(reason)}</span>
							))}
					</div>
				) : machine ? (
					"Can start new runs"
				) : (
					"No current report on new runs"
				),
			],
		};
	});
	const providers = new Map<
		string,
		{
			provider: NonNullable<
				NonNullable<DispatcherHealthReport["duty"]>["providers"]
			>[number];
			report: DispatcherHealthReport;
		}
	>();
	for (const report of reports
		.filter((row) => row.running)
		.sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))) {
		for (const provider of report.duty?.providers ?? []) {
			const key = JSON.stringify([
				report.reporterId,
				provider.executor ?? null,
				provider.id,
			]);
			if (!providers.has(key)) providers.set(key, { provider, report });
		}
	}
	const providerRows = [...providers].map(([id, { provider, report }]) => {
		const pause = provider.backoffKind
			? pauseLabels[provider.backoffKind]
			: "Paused";
		const activePause =
			provider.backoffUntil && Date.parse(provider.backoffUntil) > now;
		const failure = provider.recentFailures;
		const hosted = provider.executor === "t3";
		if (!report.duty?.providerPauses && provider.backoffStartedAt)
			events.push({
				id: `pause:${id}:${provider.backoffStartedAt}`,
				at: provider.backoffStartedAt,
				label: pause,
				description: `${provider.name} on ${report.machineName ?? report.reporterId}`,
			});
		const activeCount = active.filter(
			(run) =>
				(run.reporterId
					? run.reporterId === report.reporterId
					: run.machine && run.machine === report.machineName) &&
				(provider.executor
					? run.executor === provider.executor &&
						(!hosted || run.provider === provider.id)
					: run.provider === provider.id),
		).length;
		const quotaValid =
			!provider.resetsAt || Date.parse(provider.resetsAt) > now;
		return {
			id,
			cells: [
				provider.name,
				report.machineName ?? report.reporterId,
				provider.allowanceLeftPercent == null || !quotaValid
					? null
					: formatPercent(provider.allowanceLeftPercent / 100, 0),
				quotaValid && provider.resetsAt ? (
					<time
						dateTime={provider.resetsAt}
						title={absoluteTime(provider.resetsAt)}
					>
						{resetsIn(provider.resetsAt, now)}
					</time>
				) : (
					"—"
				),
				activePause ? (
					<>
						<Badge variant="warning">{pause}</Badge>{" "}
						<span>until {absoluteTime(provider.backoffUntil!)}</span>
					</>
				) : provider.connected ? (
					"Available"
				) : (
					"Unavailable"
				),
				failure?.attempts
					? failure.fastFailures > 0
						? `${formatPercent(failure.fastFailures / failure.attempts, 0)} (${failure.fastFailures}/${failure.attempts})`
						: null
					: "No sample",
				runs.data ? `${activeCount}${runs.data.hasMore ? "+" : ""}` : "—",
			],
		};
	});
	for (const event of activity.data?.routing ?? []) {
		const decider = routingDeciderName(
			event.decisionModel.toLowerCase().includes("jev") ? "Jev" : "Clef",
		);
		events.push({
			id: event.id,
			at: event.at,
			label: event.executor
				? `${decider} chose ${event.executor}`
				: `${decider} returned no eligible route`,
			description:
				event.likelihood === null
					? plainRoutingText(event.title)
					: `${plainRoutingText(event.title)} · ${formatPercent(event.likelihood, 0)} confidence`,
			workItemId: event.workItemId,
		});
	}
	for (const event of landings.data?.events ?? []) {
		events.push({
			id: event.id,
			at: event.createdAt,
			label: "Commit landed",
			description: event.workItemTitle,
			workItemId: event.workItemId,
		});
	}
	for (const event of activity.data?.recent ?? []) {
		events.push({
			id: `live:${event.id}:${event.liveAt}`,
			at: event.liveAt,
			label: "Went live",
			description: event.title,
			workItemId: event.id,
		});
	}
	events.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
	const eventTypes = [...new Set(events.map(({ label }) => label))].sort();
	const shownType =
		eventType && eventTypes.includes(eventType) ? eventType : null;
	const eventGroups = groupRecentEvents(events);
	const filteredEvents = shownType
		? eventGroups.filter(({ event }) => event.label === shownType)
		: eventGroups;
	const inboxCount = (page?: { data: unknown[]; hasMore: boolean }) =>
		page ? `${page.data.length}${page.hasMore ? "+" : ""}` : "—";
	const accepted = backlog.data?.pagination.total;
	return (
		<PageShell
			aria-label="Host agent"
			width="full"
			title="Host agent"
			actions={
				<Badge variant={live === "live" ? "success" : "warning"}>
					{live === "live"
						? "Live updates"
						: live === "connecting"
							? "Connecting"
							: "Reconnecting"}
				</Badge>
			}
		>
			{queries.some((query) => query.isError) && (
				<Text as="p" tone="secondary" role="caption">
					Some data could not be refreshed. Values may be out of date.
				</Text>
			)}
			{health.isPending && (
				<TableSection title="Machines" columns={[]} rows={[]} pending />
			)}
			{health.isSuccess && machines.size === 0 && (
				<Empty
					title="Connect a machine"
					description="Set up Tedix Desktop or the CLI on the computer where you want to run agents."
					contents={
						<div className="flex flex-wrap justify-center gap-x-4 gap-y-2">
							<Link href={TEDIX_DESKTOP_DOWNLOAD_URL}>
								Download Tedix Desktop
							</Link>
							<Link href={TEDIX_SUPERVISE_SETUP_URL}>
								<code>tedix supervise</code> setup
							</Link>
						</div>
					}
				/>
			)}
			{problems.map((problem) => (
				<ProblemBanner key={problem.id} problem={problem} />
			))}
			<MetricGrid columns={4} appearance="bounded">
				{[
					{
						label: "Runs now",
						value: runs.data
							? `${active.length}${runs.data.hasMore ? "+" : ""}`
							: "—",
					},
					{
						label: "Work live today",
						value: activity.data
							? `${activity.data.total} / ${dailyGoal}`
							: `— / ${dailyGoal}`,
						detail: "Ship confirmations · local day",
					},
					{
						label: "Accepted backlog",
						value: runs.data?.hasMore
							? "100+"
							: accepted != null && runs.data
								? Math.max(0, accepted - runningAccepted.size)
								: "—",
					},
					{
						label: "Needs you",
						value: `${inboxCount(questions.data)} questions · ${inboxCount(approvals.data)} approvals`,
						detail: (
							<Link href="/work?view=deck">Open questions / approvals</Link>
						),
					},
				].map(({ label, value, detail }) => (
					<MetricItem
						key={label}
						label={label}
						value={value}
						description={detail}
						emphasis="metric"
					/>
				))}
			</MetricGrid>
			{machines.size > 0 && (
				<>
					<TableSection
						title="Machines"
						columns={[
							"Status",
							"Machine",
							"Runners",
							"CLI version",
							"Last report",
							"Write tools",
							"Available RAM",
							"Minimum free RAM",
							"New runs",
						]}
						rows={machinesRows}
					/>
					<RunnerThroughputPanel machines={throughputMachines} />
					<TableSection
						title="Providers"
						columns={[
							"Provider",
							"Machine",
							"Quota left",
							"Reset",
							"Status",
							"Fast failures · 24 h",
							"Runs",
						]}
						rows={providerRows}
						empty="No providers reporting."
					/>
				</>
			)}
			<TableSection
				title="Live sessions"
				columns={[
					"Status",
					"Work",
					"Machine",
					"Elapsed",
					"Provider",
					"Model",
					"Placement",
					"Activity",
				]}
				empty="No active sessions reported."
				pending={runs.isPending}
				rows={active.map((row) => ({
					id: row.attempt.id,
					cells: [
						<RunStatusBadge
							workItemId={row.workItem.id}
							attemptId={row.attempt.id}
						/>,
						<Link href={`/work/items/${row.workItem.id}`}>
							{row.workItem.title}
						</Link>,
						row.machine ? (
							<Link
								href={`/computers#computer-${row.reporterId ?? row.machine}`}
							>
								{row.machine}
							</Link>
						) : (
							"—"
						),
						formatDurationMs(
							Math.max(0, now - Date.parse(row.attempt.startedAt)),
						) ?? "—",
						row.provider ?? row.executor ?? "—",
						row.model ?? "—",
						[row.decider, row.estimate].filter(Boolean).join(" · ") || "—",
						<RunActivity
							workItemId={row.workItem.id}
							attemptId={row.attempt.id}
						/>,
					],
				}))}
			/>
			<TableSection
				title="Recent events"
				columns={["Time", "Event", "Details"]}
				empty="No recent events reported."
				rows={filteredEvents.slice(0, eventLimit).map((group) => {
					const { event, oldestAt, count } = group;
					const workItemIds = [...group.workItemIds];
					return {
						id: event.id,
						cells: [
							<>
								<time dateTime={oldestAt}>{absoluteTime(oldestAt)}</time>
								{oldestAt !== event.at && (
									<>
										{" – "}
										<time dateTime={event.at}>{absoluteTime(event.at)}</time>
									</>
								)}
							</>,
							count > 1 ? `${event.label} ×${count}` : event.label,
							workItemIds.length === 1 ? (
								<Link href={`/work/items/${workItemIds[0]}`}>
									{event.description}
								</Link>
							) : (
								<>
									{event.description}
									{workItemIds.map((id, index) => (
										<span key={id}>
											{" · "}
											<Link href={`/work/items/${id}`}>
												Work Item {index + 1}
											</Link>
										</span>
									))}
								</>
							),
						],
					};
				})}
			/>
			{(eventTypes.length > 1 || filteredEvents.length > eventLimit) && (
				<div className="flex flex-wrap items-center gap-2">
					{eventTypes.length > 1 && (
						<>
							<Text as="span" tone="secondary" role="caption">
								Event type
							</Text>
							{[null, ...eventTypes].map((type) => (
								<Button
									key={type ?? "all"}
									size="sm"
									variant={type === shownType ? "default" : "outline"}
									aria-pressed={type === shownType}
									onClick={() => {
										setEventType(type);
										setEventLimit(EVENT_PAGE);
									}}
								>
									{type ?? "All"}
								</Button>
							))}
						</>
					)}
					{filteredEvents.length > eventLimit && (
						<Button
							size="sm"
							variant="secondary"
							onClick={() => setEventLimit((limit) => limit + EVENT_PAGE)}
						>
							Show more ({filteredEvents.length - eventLimit} older)
						</Button>
					)}
				</div>
			)}
		</PageShell>
	);
}
