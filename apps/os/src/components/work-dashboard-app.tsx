import { formatPercentPoints } from "@/lib/format";
import { formatDateTime, formatDurationMs } from "@/lib/time";
import {
	keepPreviousData,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	workDashboardSettings,
	type WorkDashboardConfig,
	type WorkDashboardScope,
} from "@tedix/api-contract/schemas/os-work-dashboard";
import type { WorkMapSignalKind } from "@tedix/api-contract/schemas/work-map";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Meter } from "@/components/kumo/meter";
import { SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { workActorReference } from "@/lib/work-actor";
import { workPrincipalTooltip, workStatusDetail } from "@/lib/work-display";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import {
	workDashboardReadyQueryOptions,
	workItemsReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { formatCount } from "@/lib/format";
import { readWorkAttemptTelemetry } from "@/lib/work-attempt-telemetry";
import { useCardSchedule } from "@/lib/use-card-schedule";
import { useDeckInbox } from "@/lib/shared-deck-inbox";
import { projectDecisionDeck } from "./decision-deck-projection";
import {
	workHref,
	workListScopeFilters,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { workRefreshOptions } from "@/lib/work-refresh";
import { DecisionDeckApp } from "./decision-deck-app";
import { useWorkPrincipalNames } from "./work-operations-shared";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";
import { WorkDashboardAreas } from "./work-dashboard-areas";

const REFRESH_MS = 30_000;
const OPEN_STAGES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
] as const;
const LIVE_STATES = ["queued", "running", "waiting", "retrying"] as const;
const EPIC_LIMIT = 8;
const LIST_LIMIT = 12;
const WEEK_MS = 7 * 24 * 60 * 60 * 1_000;

const AGENT_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
	devin: "Devin",
	cursor: "Cursor",
	antigravity: "Antigravity",
	t3: "T3",
	tedi: "tedi",
	human: "Person",
};

/** The agent behind a try, from its executor: the harness, else the executor kind. */
export function attemptAgent(attempt: {
	executorType: string;
	executorId: string | null;
	metadata: Record<string, unknown>;
	externalSessionKey?: string | null;
}): string {
	const actor = workActorReference(
		attempt.executorType,
		attempt.executorId,
		attempt.metadata,
		attempt.externalSessionKey,
	);
	return actor.harness || attempt.executorType;
}

/** A well-formed `?agent=` value, or undefined. Whether anyone ran as it is checked later. */
export function validAgentParam(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-z0-9_-]{1,40}$/i.test(value)
		? value
		: undefined;
}

function agentName(key: string) {
	return AGENT_NAMES[key] ?? key;
}

const SIGNAL_LABEL: Partial<
	Record<WorkMapSignalKind | RecoverySignal, string>
> = {
	stalled: "Stalled",
	held: "Deferred",
	waiting_on_person: "Waiting on a person",
	waiting_for_approval: "Waiting for approval",
	blocked: "Blocked",
	dependencies_blocked: "Blocked by other Work",
	latest_attempt_failed: "Last try failed",
	latest_attempt_expired: "Last try ran out of time",
	attempt_lease_elapsed: "Runner stopped reporting",
	dispatch_held: "Deferred",
};
const STUCK_MAP_SIGNALS = new Set<WorkMapSignalKind>([
	"stalled",
	"held",
	"waiting_on_person",
	"waiting_for_approval",
	"blocked",
]);
type RecoverySignal =
	| "dependencies_blocked"
	| "latest_attempt_failed"
	| "latest_attempt_expired"
	| "attempt_lease_elapsed"
	| "dispatch_held";

type Stuck = {
	id: string;
	title: string;
	projectId: string | null;
	reasons: { label: string; detail?: string }[];
	since: string | null;
	tries: number | null;
};

const DECK_CONFIG = DecisionDeckConfigSchema.parse({
	version: 1,
	cardLayout: "compact",
	gamification: false,
	limit: 100,
});

/** How many open decisions wait in each area, most first. */
function AreaDecisions({
	refreshMs,
	selected,
	onSelect,
}: {
	refreshMs: number;
	selected: string | undefined;
	onSelect: (projectId: string | undefined) => void;
}) {
	const decisions = useDeckInbox(DECK_CONFIG, "deck", refreshMs);
	const projects = useQuery(projectListQueryOptions(100));
	const { now, timeZone } = useCardSchedule();
	const { requests, work, factoryCards, factoryWaiting, approvals } = decisions;
	const runtime = approvals.data;
	const counts = useMemo(() => {
		const { rows } = projectDecisionDeck({
			config: DECK_CONFIG,
			mode: "decide",
			decisions: {
				requests,
				work,
				approvals: { data: runtime },
				factoryCards,
				factoryWaiting,
			},
			history: [],
			learningModel: undefined,
			now,
			timeZone,
		});
		const names = new Map(
			(projects.data?.data ?? []).map((row) => [row.id, row.name]),
		);
		const byArea = new Map<string, { area: string; count: number }>();
		for (const row of rows) {
			const entry = byArea.get(row.project) ?? {
				area: names.get(row.project) ?? row.project,
				count: 0,
			};
			entry.count += 1;
			byArea.set(row.project, entry);
		}
		return [...byArea]
			.map(([id, { area, count }]) => ({ id, area, count }))
			.sort((a, b) => b.count - a.count || a.area.localeCompare(b.area));
	}, [
		requests,
		work,
		runtime,
		factoryCards,
		factoryWaiting,
		projects.data,
		now,
		timeZone,
	]);
	if (counts.length === 0)
		return <Text tone="secondary">No open decisions in any area.</Text>;
	return (
		<ul className="grid gap-1" data-area-decisions>
			{counts.map(({ id, area, count }) => (
				<li key={id}>
					<button
						type="button"
						aria-pressed={selected === id}
						onClick={() => onSelect(selected === id ? undefined : id)}
						className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-kumo-tint aria-pressed:bg-kumo-tint"
					>
						<Text>{area}</Text>
						<Badge variant="warning">{count}</Badge>
					</button>
				</li>
			))}
		</ul>
	);
}

/**
 * One dashboard for any slice of Work. Each installed copy sets `scope` in
 * its manifest; the code, and the reads it makes, are the same for all.
 */
export function WorkDashboardApp({
	config,
	workspaceId,
}: {
	config: WorkDashboardConfig;
	workspaceId?: string;
}) {
	const { scope } = config;
	const projectId =
		scope.kind === "project" || scope.kind === "epic"
			? scope.projectId
			: undefined;
	const [area, setArea] = useState<string | undefined>();
	const search = useSearch({ strict: false }) as { agent?: unknown };
	const navigate = useNavigate();
	const [agentChoice, setAgentChoice] = useState<string | undefined>(() =>
		validAgentParam(search.agent),
	);
	const chooseAgent = (next: string | undefined) => {
		setAgentChoice(next);
		void navigate({
			to: ".",
			search: ((prev: Record<string, unknown>) => ({
				...prev,
				agent: next,
			})) as never,
			replace: true,
		});
	};
	const [now, setNow] = useState(() => Date.now());
	const [showAllEpics, setShowAllEpics] = useState(false);
	const [stuckReason, setStuckReason] = useState<string>();
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 15_000);
		return () => clearInterval(timer);
	}, []);
	const poll = { ...workRefreshOptions, refetchInterval: REFRESH_MS };
	const organizationScope = scope.kind === "organization";
	const readyScope = {
		projectId: scope.kind === "project" ? scope.projectId : undefined,
		goalId: scope.kind === "goal" ? scope.objectiveId : undefined,
		epicId: scope.kind === "epic" ? scope.epicId : undefined,
	};
	const ready = useQuery({
		...workDashboardReadyQueryOptions(readyScope),
		...poll,
	});
	const areaApps = useQuery({
		...osQuery.osWorkspaces.gadgets.workApps.queryOptions({
			input: { limit: 200, projectDashboardsInWorkspace: workspaceId },
		}),
		...poll,
		enabled: organizationScope && !!workspaceId,
	});

	const map = useQuery({
		...workMapQueryOptions(config.stalledAfterHours),
		...poll,
	});
	const cases = useQuery({
		...osQuery.workItems.listCases.queryOptions({
			input: { projectId, stages: [...OPEN_STAGES], limit: 50 },
		}),
		...poll,
	});
	const ungroupedSearch: WorkHomeSearch = {
		tab: "planned",
		status: "open",
		group: "none",
		project: projectId,
		goal: scope.kind === "goal" ? scope.objectiveId : undefined,
	};
	const ungrouped = useQuery({
		...osQuery.workItems.list.queryOptions({
			input: { ...workListScopeFilters(ungroupedSearch), limit: 1 },
		}),
		...poll,
		enabled: scope.kind !== "epic",
	});
	const ungroupedCount = ungrouped.data?.pagination.total;
	const running = useQuery({
		...osQuery.workItems.listAttemptProjection.queryOptions({
			input: {
				projectId,
				includeLaneState: false,
				runtimeStates: [...LIVE_STATES],
				limit: 100,
			},
		}),
		...poll,
	});
	const recent = useQuery({
		...osQuery.workItems.listAttemptProjection.queryOptions({
			input: { projectId, includeLaneState: false, limit: 100 },
		}),
		...poll,
	});
	const landed = useQuery({
		...osQuery.workItems.listAttemptProjection.queryOptions({
			input: {
				projectId,
				includeLaneState: false,
				outcomes: ["landed_unverified"],
				limit: 100,
			},
		}),
		...poll,
	});
	const recovery = useQuery({
		...osQuery.workItems.listRecoveryProjection.queryOptions({
			input: { projectId, limit: 100 },
		}),
		...poll,
	});
	const leadTime = useQuery({
		...osQuery.workItems.getLeadTime.queryOptions({ input: scope }),
		...poll,
		refetchInterval: 300_000,
	});

	const epics = useMemo(() => {
		const rows = (cases.data?.data ?? []).filter((epic) =>
			scope.kind === "epic"
				? epic.id === scope.epicId
				: scope.kind === "goal"
					? epic.objectiveId === scope.objectiveId
					: true,
		);
		return rows.sort(
			(a, b) =>
				(a.targetResolutionAt ?? "9999").localeCompare(
					b.targetResolutionAt ?? "9999",
				) || a.title.localeCompare(b.title),
		);
	}, [cases.data, scope]);
	const shownEpics = showAllEpics ? epics : epics.slice(0, EPIC_LIMIT);
	// Which Work group holds an agent's Work is only known from each group's
	// items, so with a filter on every group is read, not just the first few.
	const detailEpics = agentChoice
		? epics.slice(0, 50)
		: scope.kind === "epic"
			? shownEpics
			: [];
	const epicDetails = useQueries({
		queries: detailEpics.map((epic) => ({
			...osQuery.workItems.getCase.queryOptions({
				input: { caseId: epic.id, itemLimit: 100 },
			}),
			...poll,
		})),
	});

	const openItems = useMemo(
		() => new Map((map.data?.items ?? []).map((item) => [item.id, item])),
		[map.data],
	);
	const goalProjects = useMemo(
		() =>
			new Set(
				scope.kind === "goal"
					? (map.data?.projects ?? [])
							.filter((project) => project.objectiveId === scope.objectiveId)
							.map((project) => project.id)
					: [],
			),
		[map.data, scope],
	);
	const epicItems =
		scope.kind === "epic"
			? new Set(
					epicDetails[0]?.data?.items.data.map((row) => row.workItemId) ?? [],
				)
			: null;
	const inScope = (item: { id: string; projectId: string | null }) => {
		if (epicItems) return epicItems.has(item.id);
		if (scope.kind === "project") return item.projectId === scope.projectId;
		if (scope.kind === "goal")
			return (
				(item.projectId !== null && goalProjects.has(item.projectId)) ||
				openItems.get(item.id)?.objectiveId === scope.objectiveId
			);
		return true;
	};

	const names = useWorkPrincipalNames(map.data?.organizationId);
	const scopeName =
		scope.kind === "organization"
			? "All engineering"
			: scope.kind === "goal"
				? (map.data?.objectives.find((goal) => goal.id === scope.objectiveId)
						?.title ?? "Goal")
				: scope.kind === "epic"
					? (epics[0]?.title ?? "Work group")
					: (map.data?.projects.find((project) => project.id === projectId)
							?.name ?? "Area");

	const byAgent = (attempt: Parameters<typeof attemptAgent>[0]) =>
		!agentChoice || attemptAgent(attempt) === agentChoice;

	// Typical minutes per kind of Work, from finished tries in this scope.
	const finished = (recent.data?.data ?? []).filter(
		(row) =>
			inScope(row.workItem) &&
			byAgent(row.attempt) &&
			row.attempt.finishedAt &&
			(row.attempt.outcome === "succeeded" ||
				row.attempt.outcome === "landed_unverified"),
	);
	const typical = new Map<string, number>();
	{
		const byKind = new Map<string, number[]>();
		for (const row of finished) {
			const minutes = minutesBetween(
				row.attempt.startedAt,
				Date.parse(row.attempt.finishedAt!),
			);
			const list = byKind.get(row.workItem.workKind) ?? [];
			list.push(minutes);
			byKind.set(row.workItem.workKind, list);
		}
		for (const [kind, list] of byKind) typical.set(kind, median(list));
	}
	const tries = new Map<string, number>();
	for (const row of [
		...(recent.data?.data ?? []),
		...(running.data?.data ?? []),
	])
		tries.set(
			row.workItem.id,
			Math.max(tries.get(row.workItem.id) ?? 0, row.attempt.attemptNumber),
		);

	// The agent of each item's latest known try; Work with none has no agent.
	const agentOf = new Map<string, string>();
	let agentOptions: string[] = [];
	{
		const latest = new Map<string, number>();
		const allAgents = new Set<string>();
		for (const row of [
			...(recent.data?.data ?? []),
			...(running.data?.data ?? []),
			...(landed.data?.data ?? []),
		]) {
			const agent = attemptAgent(row.attempt);
			allAgents.add(agent);
			if ((latest.get(row.workItem.id) ?? -1) < row.attempt.attemptNumber) {
				latest.set(row.workItem.id, row.attempt.attemptNumber);
				agentOf.set(row.workItem.id, agent);
			}
		}
		if (agentChoice) allAgents.add(agentChoice);
		agentOptions = [...allAgents].sort((a, b) =>
			agentName(a).localeCompare(agentName(b)),
		);
	}

	const epicRows = agentChoice
		? detailEpics.filter((_, index) =>
				epicDetails[index]?.data?.items.data.some(
					(row) => agentOf.get(row.workItemId) === agentChoice,
				),
			)
		: shownEpics;
	const epicTotal = agentChoice ? epicRows.length : epics.length;

	const runningRows = latestPerItem(
		(running.data?.data ?? []).filter(
			(row) => inScope(row.workItem) && byAgent(row.attempt),
		),
	).sort((a, b) => a.attempt.startedAt.localeCompare(b.attempt.startedAt));
	const runningIds = new Set(runningRows.map((row) => row.workItem.id));

	const landedRows = latestPerItem(
		(landed.data?.data ?? []).filter(
			(row) =>
				inScope(row.workItem) &&
				byAgent(row.attempt) &&
				(row.workItem.disposition === "accepted" ||
					row.workItem.disposition === "proposed") &&
				!runningIds.has(row.workItem.id),
		),
	);

	const agentMatches = (id: string) =>
		!agentChoice || agentOf.get(id) === agentChoice;
	const stuck = new Map<string, Stuck>();
	const addStuck = (
		item: { id: string; title: string; projectId: string | null },
		reason: { label: string; detail?: string },
		since: string | null,
	) => {
		const row = stuck.get(item.id) ?? {
			id: item.id,
			title: item.title,
			projectId: item.projectId,
			reasons: [],
			since,
			tries: tries.get(item.id) ?? null,
		};
		if (!row.reasons.some((existing) => existing.label === reason.label))
			row.reasons.push(reason);
		if (since && (!row.since || since < row.since)) row.since = since;
		stuck.set(item.id, row);
	};
	for (const item of openItems.values()) {
		if (!inScope(item) || runningIds.has(item.id) || !agentMatches(item.id))
			continue;
		for (const signal of item.signals)
			if (STUCK_MAP_SIGNALS.has(signal.kind))
				addStuck(
					item,
					{ label: SIGNAL_LABEL[signal.kind]!, detail: signal.reason },
					signal.since,
				);
	}
	for (const row of recovery.data?.data ?? []) {
		if (!inScope(row) || runningIds.has(row.id) || !agentMatches(row.id))
			continue;
		for (const signal of row.signals)
			addStuck(
				row,
				{
					label: SIGNAL_LABEL[signal]!,
					detail:
						signal === "dispatch_held" ? row.dispatchHoldReason : undefined,
				},
				row.latestAttemptFinishedAt ?? row.sortAt,
			);
	}
	const stuckRows = [...stuck.values()].sort((a, b) =>
		(a.since ?? "9999").localeCompare(b.since ?? "9999"),
	);
	const stuckCounts = new Map<string, number>();
	for (const row of stuckRows)
		for (const { label } of row.reasons)
			stuckCounts.set(label, (stuckCounts.get(label) ?? 0) + 1);
	const stuckReasons = [...stuckCounts].sort(
		([a, aCount], [b, bCount]) => bCount - aCount || a.localeCompare(b),
	);
	const selectedReason =
		stuckReason && stuckCounts.has(stuckReason) ? stuckReason : undefined;
	const filteredStuckRows = selectedReason
		? stuckRows.filter((row) =>
				row.reasons.some(({ label }) => label === selectedReason),
			)
		: stuckRows;

	const shownLanded = landedRows.slice(0, LIST_LIMIT);
	const shownLandedIds = shownLanded.map((row) => row.workItem.id);
	const landedReadiness = useQuery({
		...workItemsReadinessQueryOptions(shownLandedIds),
		enabled: shownLandedIds.length > 0,
		...poll,
	});
	const checkWait = new Map(
		(landedReadiness.data?.data ?? []).map((row) => [
			row.workItem.id,
			row.readiness.state === "landed_verifying"
				? row.readiness.reasons[0]?.detail
				: undefined,
		]),
	);

	const queries = [map, cases, running, recent, landed, recovery];
	const dashboardQueries = [
		...queries,
		...(scope.kind !== "epic" ? [ungrouped] : []),
		leadTime,
		ready,
		...(organizationScope && workspaceId ? [areaApps] : []),
		...(shownLandedIds.length > 0 ? [landedReadiness] : []),
	];
	const failed = dashboardQueries.find((query) => query.isError);
	const lastReadAt = Math.max(
		0,
		...dashboardQueries.map((query) => query.dataUpdatedAt),
	);
	const refreshing = dashboardQueries.some((query) => query.isFetching);
	const queryClient = useQueryClient();
	const finishedOptions = finishedWorkQueryOptions(scope, now);
	const refreshAll = () =>
		Promise.all([
			...dashboardQueries.map((query) => query.refetch()),
			queryClient.refetchQueries({
				queryKey: finishedOptions.queryKey,
				exact: true,
			}),
		]);
	if (queries.some((query) => query.isPending))
		return <WorkListSkeleton rows={6} label="Reading live Work" />;

	const projectNames = new Map(
		map.data?.projects.map((project) => [project.id, project.name]),
	);
	const areas = (areaApps.data?.items ?? []).flatMap(
		({ gadget, currentRevision }) => {
			const areaScope = workDashboardSettings(currentRevision.manifest)?.scope;
			if (areaScope?.kind !== "project") return [];
			return [
				{
					projectId: areaScope.projectId,
					name: projectNames.get(areaScope.projectId) ?? gadget.name,
					href: `/workspace/${gadget.workspaceId}?workpiece=gadget:${gadget.id}&pane=workpiece`,
				},
			];
		},
	);

	return (
		<div className="grid min-w-0 gap-6 p-4" data-work-dashboard={scope.kind}>
			<header className="grid gap-1">
				<Text as="h2" role="title">
					{scopeName}
				</Text>
				<div className="flex flex-wrap items-center gap-2">
					<Text tone="secondary" role="caption">
						Live Work, updated every 30 seconds.
						{lastReadAt > 0
							? ` Read at ${formatDateTime(new Date(lastReadAt), { hour: "2-digit", minute: "2-digit" })}.`
							: ""}
					</Text>
					<Button
						variant="secondary"
						size="sm"
						disabled={refreshing}
						onClick={() => void refreshAll()}
					>
						{refreshing ? "Refreshing" : "Refresh"}
					</Button>
				</div>
			</header>
			{failed && (
				<WorkReadFailure
					title="Part of this dashboard could not be read"
					error={failed.error}
					onRetry={refreshAll}
				/>
			)}

			<label className="flex items-center gap-2 type-tedix-label">
				<span>Agent</span>
				<select
					data-agent-filter
					className="rounded border border-kumo-line bg-kumo-base px-2 py-1 type-tedix-control"
					value={agentChoice ?? ""}
					onChange={(event) => chooseAgent(event.target.value || undefined)}
				>
					<option value="">All agents</option>
					{agentOptions.map((key) => (
						<option key={key} value={key}>
							{agentName(key)}
						</option>
					))}
				</select>
			</label>

			<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
				<Tile
					label="Ready to start"
					value={ready.data?.count}
					note={[
						agentChoice && "All agents",
						ready.data?.truncated && "Partial count",
					]
						.filter(Boolean)
						.join(" · ")}
					href={workHref({
						tab: "planned",
						status: "accepted",
						readiness: "ready",
						project: readyScope.projectId,
						goal: readyScope.goalId,
						group: readyScope.epicId,
					})}
				/>
				<Tile label="Running now" value={runningRows.length} />
				<Tile label="Stuck" value={stuckRows.length} tone="warning" />
				<Tile label="Landed, not checked" value={landedRows.length} />
				<Tile label="Open work groups" value={epicTotal} />
				<Surface className="grid content-start gap-1 p-3">
					<Text role="caption" tone="secondary">
						Lead time
					</Text>
					<Text role="metric">
						{formatDurationMs(leadTime.data?.thisWeekMs) ?? "—"}
					</Text>
					<Text role="caption" tone="secondary">
						Last 7 days
					</Text>
					<Text role="caption" tone="secondary">
						Previous 7 days ·{" "}
						{formatDurationMs(leadTime.data?.lastWeekMs) ?? "—"}
					</Text>
					<Text role="caption" tone="secondary">
						Median from acceptance to completion
					</Text>
				</Surface>
			</div>

			{ready.data?.capabilityBlockers && (
				<section
					aria-labelledby="dash-capability-blockers"
					className="grid gap-2"
				>
					<SectionTitle id="dash-capability-blockers">
						Capabilities blocking coding Work
					</SectionTitle>
					{(agentChoice || ready.data.truncated) && (
						<Text role="caption" tone="secondary">
							{agentChoice && "All agents. "}
							{ready.data.truncated &&
								"Partial results: first 500 accepted items."}
						</Text>
					)}
					{ready.data.capabilityBlockers.length === 0 ? (
						<Text role="body" tone="secondary">
							No recorded capability blockers.
						</Text>
					) : (
						<ul className="grid gap-2">
							{ready.data.capabilityBlockers.map((group) => (
								<li key={group.capability}>
									<Surface className="grid gap-1 p-3">
										<Text role="label">
											{group.capability} · {formatCount(group.count)}{" "}
											{group.count === 1 ? "item" : "items"}
										</Text>
										<Text role="caption" tone="secondary">
											Oldest recorded wait:{" "}
											{group.oldestWaitSince
												? formatDurationMs(
														Math.max(
															0,
															now - Date.parse(group.oldestWaitSince),
														),
													)
												: "unknown"}
										</Text>
										<Text role="body">{group.grantPath}</Text>
										<Link href={`/work/items/${group.workItemId}`}>
											{group.oldestWaitSince
												? "Open oldest recorded wait"
												: "Open an affected item"}
										</Link>
									</Surface>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{organizationScope && areaApps.data && (
				<WorkDashboardAreas
					areas={areas}
					areasTruncated={areaApps.data.truncated}
					readyForAllAgents={!!agentChoice}
					ready={ready.data?.byProject}
					readyTruncated={ready.data?.truncated}
					running={runningRows.map((row) => row.workItem)}
					stuck={stuckRows}
					landed={landedRows.map((row) => row.workItem)}
				/>
			)}

			<section aria-labelledby="dash-needs-you" className="grid gap-2">
				<SectionTitle id="dash-needs-you">Needs you</SectionTitle>
				<Text tone="secondary" role="caption">
					Decisions only a person can make. Answer them here. These are not
					filtered by agent.
				</Text>
				{scope.kind === "organization" && (
					<AreaDecisions
						refreshMs={REFRESH_MS}
						selected={area}
						onSelect={setArea}
					/>
				)}
				{area && (
					<Text tone="secondary" role="caption">
						Showing one area's decisions.{" "}
						<button
							type="button"
							className="underline"
							onClick={() => setArea(undefined)}
						>
							Show all areas
						</button>
					</Text>
				)}
				<DecisionDeckApp
					key={area ?? "all"}
					workspaceId={workspaceId}
					refreshMs={REFRESH_MS}
					config={DecisionDeckConfigSchema.parse({
						version: 1,
						projectId: area ?? projectId,
						cardLayout: "compact",
						gamification: false,
						limit: 20,
					})}
				/>
			</section>

			<section aria-labelledby="dash-epics" className="grid gap-2">
				<SectionTitle id="dash-epics">Work groups</SectionTitle>
				{scope.kind !== "epic" && ungroupedCount !== undefined && (
					<Text tone="secondary">
						<Link href={workHref(ungroupedSearch)}>
							{formatCount(ungroupedCount)}{" "}
							{ungroupedCount === 1 ? "open item is" : "open items are"} in no
							work group
						</Link>
					</Text>
				)}
				{epicTotal === 0 ? (
					<Text tone="secondary">No open work groups here.</Text>
				) : (
					<ul className="grid gap-2">
						{epicRows.map((epic) => {
							const {
								finishedItemCount: finished,
								cancelledItemCount: cancelled,
								totalItemCount: eligible,
							} = epic;
							const percent = eligible
								? Math.round((finished / eligible) * 100)
								: 0;
							const caption =
								cancelled === undefined
									? "Progress unavailable"
									: eligible + cancelled
										? `${finished} of ${eligible} finished, ${cancelled} cancelled (${formatPercentPoints(percent)})`
										: "No Work linked yet";
							const target = epic.targetResolutionAt;
							const pace =
								cancelled !== undefined && target
									? paceLabel(epic.openedAt, target, percent, now)
									: null;
							return (
								<Surface
									key={epic.id}
									render={<li />}
									className="grid gap-1 p-3"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<Link
											variant="record"
											href={`/work/cases/${epic.id}`}
											className="min-w-0"
										>
											{epic.title}
										</Link>
										{pace && <Badge variant={pace.variant}>{pace.label}</Badge>}
									</div>
									{cancelled !== undefined && (
										<Meter
											label={`${epic.title} progress`}
											hideLabel
											value={percent}
										/>
									)}
									<Text role="caption" tone="secondary">
										{caption}
										{" · "}
										{target
											? `Target ${formatDateTime(new Date(target), { dateStyle: "medium" })}`
											: "No target date"}
									</Text>
								</Surface>
							);
						})}
					</ul>
				)}
				{!agentChoice && epics.length > EPIC_LIMIT ? (
					<div>
						<Button
							variant="secondary"
							className="min-h-11"
							onClick={() => setShowAllEpics(!showAllEpics)}
						>
							{showAllEpics ? "Show fewer" : `Show all ${epics.length}`}
						</Button>
					</div>
				) : null}
			</section>

			<section aria-labelledby="dash-running" className="grid gap-2">
				<SectionTitle id="dash-running">Running now</SectionTitle>
				{runningRows.length === 0 ? (
					<Text tone="secondary">Nothing is running here.</Text>
				) : (
					<table className="w-full text-left type-tedix-body">
						<thead>
							<tr className="text-kumo-subtle">
								<th className="py-1 font-normal">Work</th>
								<th className="py-1 font-normal">Who</th>
								<th className="py-1 font-normal">Model</th>
								<th className="py-1 text-right font-normal">Usage so far</th>
								<th className="py-1 text-right font-normal">Minutes</th>
								<th className="py-1 text-right font-normal">Typical</th>
							</tr>
						</thead>
						<tbody>
							{runningRows
								.slice(0, LIST_LIMIT * 2)
								.map(({ attempt, workItem }) => {
									const actor = workActorReference(
										attempt.executorType,
										attempt.executorId,
										attempt.metadata,
										attempt.externalSessionKey,
									);
									const minutes = minutesBetween(attempt.startedAt, now);
									const usual = typical.get(workItem.workKind);
									return (
										<tr key={attempt.id} className="border-t border-kumo-line">
											<td className="py-1 pr-2">
												<WorkLink id={workItem.id} title={workItem.title} />
											</td>
											<td className="py-1 pr-2">
												{actor.harness ??
													workPrincipalTooltip(
														attempt.executorType,
														attempt.executorId,
														names,
													)}
											</td>
											<td className="py-1 pr-2">
												{attemptModel(attempt.metadata) ?? "—"}
											</td>
											<td className="py-1 pr-2 text-right">
												{attemptUsageSoFar(attempt.metadata) ?? ""}
											</td>
											<td
												className={`py-1 text-right ${
													usual !== undefined && minutes > usual * 2
														? "text-kumo-warning"
														: ""
												}`}
											>
												{minutes}
											</td>
											<td className="py-1 text-right text-kumo-subtle">
												{usual === undefined ? "—" : usual}
											</td>
										</tr>
									);
								})}
						</tbody>
					</table>
				)}
			</section>

			<section aria-labelledby="dash-stuck" className="grid gap-2">
				<SectionTitle id="dash-stuck">Stuck ({stuckRows.length})</SectionTitle>
				{stuckReasons.length > 0 && (
					<div
						role="group"
						aria-label="Stuck reasons"
						className="flex flex-wrap gap-2"
					>
						<Button
							type="button"
							size="sm"
							variant={selectedReason ? "outline" : "secondary"}
							aria-pressed={!selectedReason}
							onClick={() => setStuckReason(undefined)}
						>
							All {stuckRows.length}
						</Button>
						{stuckReasons.map(([label, count]) => (
							<Button
								key={label}
								type="button"
								size="sm"
								variant={selectedReason === label ? "secondary" : "outline"}
								aria-pressed={selectedReason === label}
								onClick={() => setStuckReason(label)}
							>
								{label} {count}
							</Button>
						))}
					</div>
				)}
				{stuckRows.length === 0 ? (
					<Text tone="secondary">Nothing is stuck here.</Text>
				) : (
					<ul className="grid gap-2">
						{filteredStuckRows.slice(0, LIST_LIMIT).map((row) => (
							<Surface key={row.id} render={<li />} className="grid gap-1 p-3">
								<WorkLink id={row.id} title={row.title} />
								<div className="flex flex-wrap items-center gap-1">
									{row.reasons.map((reason) => (
										<Badge
											key={reason.label}
											variant={reasonVariant(reason.label)}
										>
											{reason.label}
										</Badge>
									))}
									<Text role="caption" tone="secondary">
										{[
											row.since && `for ${ageLabel(row.since, now)}`,
											row.tries &&
												`${row.tries} ${row.tries === 1 ? "try" : "tries"}`,
										]
											.filter(Boolean)
											.join(" · ")}
									</Text>
								</div>
								{row.reasons
									.filter((reason) => reason.detail)
									.slice(0, 1)
									.map((reason) => (
										<Text key="detail" role="caption" tone="secondary">
											{reason.detail && workStatusDetail(reason.detail)}
										</Text>
									))}
							</Surface>
						))}
					</ul>
				)}
				{filteredStuckRows.length > LIST_LIMIT && (
					<Text tone="secondary" role="caption">
						{`Showing the ${LIST_LIMIT} stuck longest of ${filteredStuckRows.length}.`}
					</Text>
				)}
			</section>

			<section aria-labelledby="dash-landed" className="grid gap-2">
				<SectionTitle id="dash-landed">Landed, not yet checked</SectionTitle>
				{landedRows.length === 0 ? (
					<Text tone="secondary">Nothing is waiting for a check.</Text>
				) : (
					<ul className="grid gap-1">
						{shownLanded.map(({ attempt, workItem }) => (
							<li key={attempt.id} className="grid gap-0.5">
								<div className="flex flex-wrap gap-2">
									<WorkLink id={workItem.id} title={workItem.title} />
									<Text role="caption" tone="secondary">
										landed{" "}
										{ageLabel(attempt.finishedAt ?? attempt.startedAt, now)} ago
									</Text>
								</div>
								{checkWait.get(workItem.id) && (
									<Text role="caption" tone="secondary">
										{workStatusDetail(checkWait.get(workItem.id)!)}
									</Text>
								)}
							</li>
						))}
					</ul>
				)}
			</section>

			<FinishedThisWeek key={JSON.stringify(scope)} options={finishedOptions} />

			<section aria-labelledby="dash-estimate" className="grid gap-2">
				<SectionTitle id="dash-estimate">Estimate and actual</SectionTitle>
				<Text tone="secondary" role="caption">
					The estimate is the median time of the last finished tries of the same
					kind of Work here.
				</Text>
				{finished.length === 0 ? (
					<Text tone="secondary">No finished tries to compare yet.</Text>
				) : (
					<table className="w-full text-left type-tedix-body">
						<thead>
							<tr className="text-kumo-subtle">
								<th className="py-1 font-normal">Work</th>
								<th className="py-1 text-right font-normal">Estimate (min)</th>
								<th className="py-1 text-right font-normal">Actual (min)</th>
							</tr>
						</thead>
						<tbody>
							{finished.slice(0, LIST_LIMIT).map(({ attempt, workItem }) => {
								const actual = minutesBetween(
									attempt.startedAt,
									Date.parse(attempt.finishedAt!),
								);
								const estimate = typical.get(workItem.workKind) ?? actual;
								return (
									<tr key={attempt.id} className="border-t border-kumo-line">
										<td className="py-1 pr-2">
											<WorkLink id={workItem.id} title={workItem.title} />
										</td>
										<td className="py-1 text-right">{estimate}</td>
										<td
											className={`py-1 text-right ${
												actual > estimate * 2 ? "text-kumo-warning" : ""
											}`}
										>
											{actual}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				)}
			</section>
		</div>
	);
}

function finishedWorkQueryOptions(scope: WorkDashboardScope, now: number) {
	return osQuery.workItems.list.queryOptions({
		input: {
			disposition: "completed",
			changedSince: new Date(
				Math.floor(now / REFRESH_MS) * REFRESH_MS - WEEK_MS,
			).toISOString(),
			sortBy: "completion",
			includeCommitProof: true,
			limit: 20,
			...(scope.kind === "project" || scope.kind === "epic"
				? { projectId: scope.projectId }
				: {}),
			...(scope.kind === "epic" ? { epicId: scope.epicId } : {}),
			...(scope.kind === "goal" ? { objectiveId: scope.objectiveId } : {}),
		},
	});
}

function FinishedThisWeek({
	options,
}: {
	options: ReturnType<typeof finishedWorkQueryOptions>;
}) {
	const recent = useQuery({ ...options, placeholderData: keepPreviousData });
	return (
		<section aria-labelledby="dash-finished" className="grid gap-2">
			<SectionTitle id="dash-finished">Finished this week</SectionTitle>
			{recent.isPending ? (
				<WorkListSkeleton rows={3} label="Reading completed Work" />
			) : recent.isError ? (
				<WorkReadFailure
					title="Completed Work could not be read"
					error={recent.error}
					onRetry={() => recent.refetch()}
				/>
			) : recent.data.data.length ? (
				<ol className="grid gap-2">
					{recent.data.data.map(({ id, title, latestAttempt }) => {
						const proof = latestAttempt?.commitProof;
						return (
							<li key={id} className="grid gap-0.5">
								<WorkLink id={id} title={title} />
								{proof && (
									<div className="flex flex-wrap gap-x-3 gap-y-1">
										{proof.shas.map((sha) => (
											<Link
												key={sha}
												href={
													proof.repository
														? `https://github.com/${proof.repository}/commit/${sha}`
														: `https://github.com/search?q=hash%3A${sha}&type=commits`
												}
												target="_blank"
												rel="noreferrer"
												className="break-all font-mono type-tedix-caption"
											>
												{sha}
											</Link>
										))}
									</div>
								)}
							</li>
						);
					})}
				</ol>
			) : (
				<Text tone="secondary">No Work finished here in the last 7 days.</Text>
			)}
		</section>
	);
}

function Tile({
	label,
	value,
	tone,
	href,
	note,
}: {
	label: string;
	value: number | undefined;
	tone?: "warning";
	href?: string;
	note?: string;
}) {
	return (
		<Surface className="grid gap-1 p-3">
			<Text role="caption" tone="secondary">
				{href ? <Link href={href}>{label}</Link> : label}
			</Text>
			<Text
				role="metric"
				className={
					tone && value !== undefined && value > 0
						? "text-kumo-warning"
						: undefined
				}
			>
				{value === undefined ? "—" : formatCount(value)}
			</Text>
			{note && (
				<Text role="caption" tone="secondary">
					{note}
				</Text>
			)}
		</Surface>
	);
}

function WorkLink({ id, title }: { id: string; title: string }) {
	return (
		<Link variant="record" href={`/work/items/${id}`} className="min-w-0">
			<span className="line-clamp-2 break-words">{title}</span>
		</Link>
	);
}

function latestPerItem<
	T extends { attempt: { attemptNumber: number }; workItem: { id: string } },
>(rows: T[]): T[] {
	const latest = new Map<string, T>();
	for (const row of rows) {
		const seen = latest.get(row.workItem.id);
		if (!seen || seen.attempt.attemptNumber < row.attempt.attemptNumber)
			latest.set(row.workItem.id, row);
	}
	return [...latest.values()];
}

/** The model a runner reported for the try, then the one it was routed to. */
export function attemptModel(metadata: Record<string, unknown>): string | null {
	const telemetry = record(metadata.runnerTelemetry);
	const routing = record(metadata.routing);
	const model = [
		telemetry.model,
		routing.model,
		routing.configuredModel,
		metadata.model,
	].find((value) => typeof value === "string" && value.trim());
	const provider = [telemetry.provider, routing.provider].find(
		(value) => typeof value === "string" && value.trim(),
	);
	if (typeof model !== "string") return null;
	return typeof provider === "string" ? `${provider} / ${model}` : model;
}

/** Tokens and estimated cost the runner has reported so far, or null when unknown. */
export function attemptUsageSoFar(
	metadata: Record<string, unknown>,
): string | null {
	const { usage, costValueLabel } = readWorkAttemptTelemetry({ metadata });
	const total = usage
		? (usage.input ?? 0) + (usage.output ?? 0) + (usage.reasoning ?? 0)
		: 0;
	const parts = [
		total > 0 ? `${formatCount(total)} tokens` : null,
		costValueLabel ? `est. ${costValueLabel}` : null,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : null;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function minutesBetween(startIso: string, end: number) {
	return Math.max(0, Math.round((end - Date.parse(startIso)) / 60_000));
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2
		? sorted[middle]!
		: Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function ageLabel(iso: string, now: number) {
	const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} h`;
	return `${Math.floor(hours / 24)} days`;
}

/** Compares finished share with elapsed share of the time to the target date. */
export function paceLabel(
	openedAt: string,
	target: string,
	percentDone: number,
	now: number,
): { label: string; variant: BadgeVariant } {
	const start = Date.parse(openedAt);
	const end = Date.parse(target);
	if (now > end)
		return percentDone >= 100
			? { label: "Done", variant: "success" }
			: { label: "Past target", variant: "error" };
	const elapsed =
		end > start ? Math.round(((now - start) / (end - start)) * 100) : 100;
	return percentDone + 10 >= elapsed
		? { label: "On track", variant: "success" }
		: { label: "Behind", variant: "warning" };
}

function reasonVariant(label: string): BadgeVariant {
	if (label === "Waiting on a person" || label === "Waiting for approval")
		return "info";
	if (label === "Deferred") return "secondary";
	return "warning";
}
