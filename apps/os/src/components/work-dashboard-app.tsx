import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
	workDashboardSettings,
	type WorkDashboardConfig,
} from "@tedix/api-contract/schemas/os-work-dashboard";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/kumo/button";
import { PageToolbar } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { KumoSelect } from "@/components/kumo/select";
import { osQuery } from "@/lib/os-query-options";
import {
	workDashboardReadyQueryOptions,
	workItemsReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { formatDateTime } from "@/lib/time";
import {
	agentName,
	attemptAgent,
	collectStuckRows,
	dashboardAgents,
	latestPerItem,
	typicalMinutesByKind,
	validAgentParam,
} from "@/lib/work-dashboard-metrics";
import {
	workListScopeFilters,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkDashboardAreas } from "./work-dashboard-areas";
import {
	EstimateAndActual,
	LandedWork,
	RunningWork,
} from "./work-dashboard-attempts";
import {
	FinishedThisWeek,
	finishedWorkQueryOptions,
} from "./work-dashboard-finished-this-week";
import { NeedsYou } from "./work-dashboard-needs-you";
import {
	CapabilityBlockers,
	DashboardSummary,
} from "./work-dashboard-overview";
import { LIST_LIMIT, REFRESH_MS } from "./work-dashboard-shared";
import { StuckWork } from "./work-dashboard-stuck-work";
import { WorkGroups } from "./work-dashboard-work-groups";
import { useWorkPrincipalNames } from "./work-operations-shared";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";

const OPEN_STAGES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
] as const;
const LIVE_STATES = ["queued", "running", "waiting", "retrying"] as const;
const EPIC_LIMIT = 8;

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

	const finished = (recent.data?.data ?? []).filter(
		(row) =>
			inScope(row.workItem) &&
			byAgent(row.attempt) &&
			row.attempt.finishedAt &&
			(row.attempt.outcome === "succeeded" ||
				row.attempt.outcome === "landed_unverified"),
	);
	const typical = typicalMinutesByKind(finished);
	const tries = new Map<string, number>();
	for (const row of [
		...(recent.data?.data ?? []),
		...(running.data?.data ?? []),
	])
		tries.set(
			row.workItem.id,
			Math.max(tries.get(row.workItem.id) ?? 0, row.attempt.attemptNumber),
		);

	const { agentOf, agentOptions } = dashboardAgents(
		[
			...(recent.data?.data ?? []),
			...(running.data?.data ?? []),
			...(landed.data?.data ?? []),
		],
		agentChoice,
	);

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
	const stuckRows = collectStuckRows({
		openItems: openItems.values(),
		recovery: recovery.data?.data ?? [],
		tries,
		inScope,
		runningIds,
		agentMatches,
	});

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
		<PageShell
			width="full"
			className="overflow-visible"
			data-work-dashboard={scope.kind}
			title={scopeName}
			description={
				<>
					Live Work, updated every 30 seconds.
					{lastReadAt > 0
						? ` Read at ${formatDateTime(new Date(lastReadAt), { hour: "2-digit", minute: "2-digit" })}.`
						: ""}
				</>
			}
			actions={
				<Button
					variant="secondary"
					size="sm"
					disabled={refreshing}
					onClick={() => void refreshAll()}
				>
					{refreshing ? "Refreshing" : "Refresh"}
				</Button>
			}
		>
			{failed && (
				<WorkReadFailure
					title="Part of this dashboard could not be read"
					error={failed.error}
					onRetry={refreshAll}
				/>
			)}

			<PageToolbar appearance="inline">
				<KumoSelect
					label="Agent"
					className="w-auto min-w-40"
					size="sm"
					value={agentChoice ?? ""}
					items={[
						{ value: "", label: "All agents" },
						...agentOptions.map((key) => ({
							value: key,
							label: agentName(key),
						})),
					]}
					onValueChange={(value) => chooseAgent(value || undefined)}
				/>
			</PageToolbar>

			<DashboardSummary
				ready={ready.data}
				readyScope={readyScope}
				agentChoice={agentChoice}
				runningCount={runningRows.length}
				stuckCount={stuckRows.length}
				landedCount={landedRows.length}
				epicTotal={epicTotal}
				leadTime={leadTime.data}
			/>

			{ready.data?.capabilityBlockers && (
				<CapabilityBlockers
					blockers={ready.data.capabilityBlockers}
					truncated={ready.data.truncated}
					agentChoice={agentChoice}
					now={now}
				/>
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

			<NeedsYou
				organizationScope={organizationScope}
				projectId={projectId}
				workspaceId={workspaceId}
				area={area}
				setArea={setArea}
			/>

			<WorkGroups
				ungroupedCount={scope.kind !== "epic" ? ungroupedCount : undefined}
				ungroupedSearch={ungroupedSearch}
				epicRows={epicRows}
				epicTotal={epicTotal}
				canExpand={!agentChoice && epics.length > EPIC_LIMIT}
				showAllEpics={showAllEpics}
				setShowAllEpics={setShowAllEpics}
				now={now}
			/>

			<RunningWork
				runningRows={runningRows}
				names={names}
				typical={typical}
				now={now}
			/>
			<StuckWork
				stuckRows={stuckRows}
				stuckReason={stuckReason}
				setStuckReason={setStuckReason}
				now={now}
			/>
			<LandedWork shownLanded={shownLanded} checkWait={checkWait} now={now} />

			<FinishedThisWeek key={JSON.stringify(scope)} options={finishedOptions} />

			<EstimateAndActual finished={finished} typical={typical} />
		</PageShell>
	);
}
