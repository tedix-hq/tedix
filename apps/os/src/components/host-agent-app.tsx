import { PageShell } from "@/components/kumo/page-shell";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { useOsFormattingPreferences } from "@/lib/format";
import { groupRunnerProblems } from "@/lib/runner-skip-reasons";
import { isAgentLane } from "@/lib/computer-agent-rows";
import { formatDurationMs } from "@/lib/time";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import {
	TEDIX_DESKTOP_DOWNLOAD_URL,
	TEDIX_SUPERVISE_SETUP_URL,
} from "@/lib/public-links-config";
import { useNow } from "@/lib/use-now";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { Badge } from "./kumo/badge";
import { LoadError } from "./kumo/alert";
import { Button } from "./kumo/button";
import { Empty } from "./kumo/empty";
import { Link } from "./kumo/link";
import { MetricGrid, MetricItem } from "./kumo/metric-grid";
import {
	addActivityEvents,
	machineRows,
	providerRows,
	recentEventRows,
} from "./host-agent-rows";
import {
	RunActivity,
	RunStatusBadge,
	TableSection,
} from "./host-agent-sections";
import {
	attemptPlacement,
	groupRecentEvents,
	type HostAgentEvent,
	reporting,
	useHostAgentUpdates,
} from "./host-agent-updates";
import { ProblemBanner } from "./runner-problem-banner";
import { RunnerThroughputPanel } from "./runner-throughput-panel";
import { Text } from "./kumo/text";

const EVENT_PAGE = 40;

export function HostAgentApp({ dailyGoal }: { dailyGoal: number }) {
	useOsFormattingPreferences();
	const now = useNow(true, 5_000);
	const [eventLimit, setEventLimit] = useState(EVENT_PAGE);
	const [eventType, setEventType] = useState<string | null>(null);
	const day = new Date(now);
	day.setHours(0, 0, 0, 0);
	const health = useQuery({
		...dispatcherHealthQueryOptions(),
		meta: LIVE_QUERY_META,
	});
	const runs = useQuery(
		osQuery.workItems.listAttemptProjection.queryOptions({
			meta: LIVE_QUERY_META,
			input: {
				runtimeStates: ["running"],
				includeLaneState: false,
				limit: 100,
			},
		}),
	);
	const backlog = useQuery(
		osQuery.workItems.list.queryOptions({
			meta: LIVE_QUERY_META,
			input: { disposition: "accepted", limit: 1, offset: 0 },
		}),
	);
	const questions = useQuery(
		osQuery.workInteractions.listInbox.queryOptions({
			meta: LIVE_QUERY_META,
			input: { states: ["open"], limit: 100 },
		}),
	);
	const approvals = useQuery(
		osQuery.workApprovals.listInbox.queryOptions({
			meta: LIVE_QUERY_META,
			input: { statuses: ["pending"], limit: 100 },
		}),
	);
	const activity = useQuery(
		osQuery.dispatcherHealth.getSupervisorActivity.queryOptions({
			meta: LIVE_QUERY_META,
			input: { since: day.toISOString() },
		}),
	);
	const landings = useQuery(
		osQuery.workItems.listActivity.queryOptions({
			meta: LIVE_QUERY_META,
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
	const failedQueries = queries.filter((query) => query.isError);
	const live = useHostAgentUpdates();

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
	const events: HostAgentEvent[] = [];
	const { machinesRows, throughputMachines } = machineRows(
		health.data?.data ?? [],
		now,
		liveReports,
		events,
	);
	const providerTableRows = providerRows(
		reports,
		active,
		runs.data,
		now,
		events,
	);
	addActivityEvents(
		events,
		activity.data?.routing ?? [],
		landings.data?.events ?? [],
		activity.data?.recent ?? [],
	);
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
			{failedQueries.length > 0 && (
				<LoadError
					title="Some data could not be refreshed"
					help="Values may be out of date."
					error={failedQueries[0]?.error}
					onRetry={() =>
						Promise.all(
							failedQueries.map((query) =>
								query.refetch({ cancelRefetch: false }),
							),
						)
					}
					retrying={failedQueries.some((query) => query.isFetching)}
				/>
			)}
			{health.isPending && (
				<TableSection title="Machines" columns={[]} rows={[]} pending />
			)}
			{health.isSuccess && machinesRows.length === 0 && (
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
			{machinesRows.length > 0 && (
				<>
					<TableSection
						title="Machines"
						columns={[
							"Status",
							"Computer",
							"Agents",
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
							"Computer",
							"Quota left",
							"Reset",
							"Status",
							"Fast failures · 24 h",
							"Runs",
						]}
						rows={providerTableRows}
						empty="No providers reporting."
					/>
				</>
			)}
			<TableSection
				title="Live sessions"
				columns={[
					"Status",
					"Work",
					"Computer",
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
				rows={recentEventRows(filteredEvents.slice(0, eventLimit))}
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
