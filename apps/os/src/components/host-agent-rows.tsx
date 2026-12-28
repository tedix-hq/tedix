import {
	DISPATCHER_HEALTH_REPORT_INTERVAL_MS,
	type DispatcherHealthReport,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { runnerProblemDetail } from "@tedix/api-contract/utils/runner-problem";
import { formatPercent } from "@/lib/format";
import {
	plainRoutingText,
	routingDeciderName,
} from "@/lib/routing-decider-names";
import { absoluteTime } from "@/lib/time";
import { Badge } from "./kumo/badge";
import { Link } from "./kumo/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "./kumo/tooltip";
import {
	type HostAgentEvent,
	groupRecentEvents,
	memory,
	resetsIn,
} from "./host-agent-updates";
import type { TableSectionRow } from "./host-agent-sections";

const pauseLabels = {
	budget: "Quota pause",
	auth: "Sign-in pause",
	preparation: "Setup pause",
	"fast-failures": "Fast-failure pause",
};

export function machineReportGroups(
	reports: readonly DispatcherHealthReport[],
) {
	const machines = new Map<string, DispatcherHealthReport[]>();
	for (const report of reports) {
		const rows = machines.get(report.reporterId) ?? [];
		rows.push(report);
		machines.set(report.reporterId, rows);
	}
	return [...machines].map(([id, rows]) => {
		const sorted = rows.sort((a, b) =>
			b.reportedAt.localeCompare(a.reportedAt),
		);
		return {
			id,
			reports: sorted,
			latest: sorted[0]!,
			name: sorted.find(({ machineName }) => machineName)?.machineName ?? id,
			cliVersion: sorted.find(({ cliVersion }) => cliVersion)?.cliVersion,
			writeEnabled: sorted.find(
				({ machineWriteEnabled }) => typeof machineWriteEnabled === "boolean",
			)?.machineWriteEnabled,
		};
	});
}

export function machineRows(
	reports: DispatcherHealthReport[],
	now: number,
	liveReports: Set<DispatcherHealthReport>,
	events: HostAgentEvent[],
) {
	const throughputMachines: { name: string; lastSeen: string }[] = [];
	const machines = machineReportGroups(reports);
	const machinesRows = machines.map<TableSectionRow>((group) => {
		const {
			id,
			reports: sorted,
			latest,
			name,
			cliVersion,
			writeEnabled,
		} = group;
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
					label: "Agent restarted",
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
					? `${lanes.filter((lane) => lane.running).length}/${lanes.length} agents running`
					: "No agent has reported recently",
				cliVersion,
				<time dateTime={lastReport}>{absoluteTime(lastReport)}</time>,
				writeEnabled == null ? null : writeEnabled ? "On" : "Off",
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
	return { machinesRows, throughputMachines };
}

export function providerRows(
	reports: DispatcherHealthReport[],
	active: {
		reporterId: string | null;
		machine: string | null;
		executor: string | null;
		provider: string | null;
	}[],
	runs: { hasMore: boolean } | undefined,
	now: number,
	events: HostAgentEvent[],
) {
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
				runs ? `${activeCount}${runs.hasMore ? "+" : ""}` : "—",
			],
		};
	});
	return providerRows;
}

export function addActivityEvents(
	events: HostAgentEvent[],
	routing: {
		id: string;
		at: string;
		decisionModel: string;
		executor?: string | null;
		likelihood: number | null;
		title: string;
		workItemId?: string;
	}[],
	landings: {
		id: string;
		createdAt: string;
		workItemTitle: string;
		workItemId?: string;
	}[],
	live: { id: string; liveAt: string; title: string }[],
) {
	for (const event of routing) {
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
	for (const event of landings) {
		events.push({
			id: event.id,
			at: event.createdAt,
			label: "Change saved",
			description: event.workItemTitle,
			workItemId: event.workItemId,
		});
	}
	for (const event of live) {
		events.push({
			id: `live:${event.id}:${event.liveAt}`,
			at: event.liveAt,
			label: "Change released",
			description: event.title,
			workItemId: event.id,
		});
	}
}

export function recentEventRows(
	groups: ReturnType<typeof groupRecentEvents>,
): TableSectionRow[] {
	return groups.map((group) => {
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
								<Link href={`/work/items/${id}`}>Task {index + 1}</Link>
							</span>
						))}
					</>
				),
			],
		};
	});
}
