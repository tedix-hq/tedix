import { useQuery } from "@tanstack/react-query";
import { isLocalSession } from "@/lib/local-inference";
import { WorkAgentSessionEffectiveStateSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { useMemo, useState } from "react";
import type { AgentsConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Text } from "@/components/kumo/text";
import { Toolbar } from "@/components/kumo/toolbar";
import {
	AGENT_HARNESS_LABEL,
	describeSession,
	filterAgentSessions,
	formatMeasuredTotals,
	laneDailyTotals,
	sessionHarnesses,
	sortAgentSessions,
} from "@/components/agent-session-labels";
import {
	DiscoveredSessionDetails,
	SessionDetails,
	STATE_BADGE,
	type Inspect,
} from "@/components/agent-session-cells";
import { AgentSessionsTable } from "@/components/agent-sessions-table";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import { ChatSessionRun } from "@/components/chat-session-run";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { chatSessions } from "@/lib/discovered-sessions";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import {
	discoveredAgentSessionsQueryOptions,
	workAgentSessionsQueryOptions,
} from "@/lib/query-options/work-operations";
import { useOsFormattingPreferences } from "@/lib/format";

export function AgentSessionsBoard({
	config,
	sessionControls,
}: {
	config: AgentsConfig;
	sessionControls?: boolean;
}) {
	useOsFormattingPreferences();
	const [project, setProject] = useState("all");
	const [state, setState] = useState("all");
	const [harness, setHarness] = useState("all");
	const [search, setSearch] = useState("");
	const [inspect, setInspect] = useState<Inspect | null>(null);
	const [inspectOpen, setInspectOpen] = useState(false);
	const now = new Date();
	const includeEnded =
		sessionControls ||
		config.states?.includes("ended") === true ||
		state === "ended";
	const query = useQuery(
		workAgentSessionsQueryOptions(
			includeEnded,
			sessionControls ? false : undefined,
		),
	);
	const discovered = useQuery({
		...discoveredAgentSessionsQueryOptions(),
		enabled: sessionControls === true,
	});
	const machines = useQuery({
		...osQuery.machines.list.queryOptions(),
		enabled: sessionControls === true,
		refetchInterval: 60_000,
	});
	const source =
		query.data && sessionControls
			? chatSessions(
					query.data,
					discovered.data?.sessions ?? [],
					machines.data?.machines ?? [],
					now,
				)
			: query.data;
	const projects = useQuery(projectListQueryOptions(100));
	const projectNames = useMemo(
		() =>
			new Map(
				(projects.data?.data ?? []).map((project) => [
					project.id,
					project.name,
				]),
			),
		[projects.data],
	);
	const availableStates =
		config.states ?? WorkAgentSessionEffectiveStateSchema.options;
	const scoped =
		source &&
		filterAgentSessions(source, config, {
			project,
			state: "all",
			harness: "all",
		});
	const stateScoped =
		source &&
		filterAgentSessions(source, config, {
			project,
			state: "all",
			harness,
		});
	const harnesses = sessionHarnesses(scoped?.sessions ?? [], config.harnesses);
	const data =
		source && filterAgentSessions(source, config, { project, state, harness });
	const allVisibleCount = stateScoped
		? stateScoped.sessions.filter(
				(session) =>
					includeEnded ||
					session.effectiveState !== "ended" ||
					Boolean(session.telemetry),
			).length
		: 0;
	const stateTabs = useMemo(
		() => [
			{
				value: "all",
				label: allVisibleCount > 0 ? `All (${allVisibleCount})` : "All",
			},
			...availableStates.map((value) => {
				const count = stateScoped?.counts[value] ?? 0;
				return {
					value,
					label:
						count > 0
							? `${STATE_BADGE[value].label} (${count})`
							: STATE_BADGE[value].label,
				};
			}),
		],
		[allVisibleCount, availableStates, stateScoped],
	);

	const ordered = data ? sortAgentSessions(data.sessions, includeEnded) : [];
	const needle = search.trim().toLowerCase();
	const rows = needle
		? ordered.filter((session) => {
				const view = describeSession(session, projectNames, sessionControls);
				return [view.title, view.meta, view.taskTitle, view.activityLine].some(
					(value) => value?.toLowerCase().includes(needle),
				);
			})
		: ordered;
	const filtered =
		needle !== "" || project !== "all" || state !== "all" || harness !== "all";
	const totalsText = data
		? formatMeasuredTotals(laneDailyTotals(data.sessions, now))
		: null;
	const inspectView = inspect
		? describeSession(inspect.session, projectNames, sessionControls)
		: null;
	const openInspect = (next: Inspect) => {
		setInspect(next);
		setInspectOpen(true);
	};

	return (
		<PageShell
			width="xl"
			data-workspace-app-entry="agents"
			title="Sessions"
			description="See which sessions are working, waiting or need your help."
			actions={!isLocalSession() && <Link href="/usage">View usage</Link>}
		>
			<RunnersNowBlock />
			<ListLayout
				filters={
					<Toolbar
						aria-label="Filter sessions"
						className="flex w-full max-w-full sm:w-fit"
					>
						{availableStates.length > 1 ? (
							<Select
								value={state}
								onValueChange={(value) => setState(value ?? "all")}
							>
								<SelectTrigger
									variant="toolbar"
									aria-label="Session state"
									className="min-w-0 flex-1 sm:flex-initial"
								>
									<SelectValue>
										{stateTabs.find((tab) => tab.value === state)?.label ??
											stateTabs[0]?.label ??
											"All"}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{stateTabs.map((tab) => (
										<SelectItem key={tab.value} value={tab.value}>
											{tab.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
						<Select
							value={project}
							onValueChange={(value) => setProject(value ?? "all")}
						>
							<SelectTrigger
								variant="toolbar"
								aria-label="Agent project"
								className="min-w-0 flex-1 sm:flex-initial"
							>
								<SelectValue>
									{project === "all"
										? config.projectId
											? (projectNames.get(config.projectId) ??
												"Configured project")
											: "All projects"
										: (projectNames.get(project) ?? "Selected project")}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">
									{config.projectId
										? (projectNames.get(config.projectId) ??
											"Configured project")
										: "All projects"}
								</SelectItem>
								{!config.projectId &&
									[...projectNames].map(([id, name]) => (
										<SelectItem key={id} value={id}>
											{name}
										</SelectItem>
									))}
							</SelectContent>
						</Select>
						<Select
							value={harness}
							onValueChange={(value) => setHarness(value ?? "all")}
						>
							<SelectTrigger
								variant="toolbar"
								aria-label="Agent harness"
								className="min-w-0 flex-1 sm:flex-initial"
							>
								<SelectValue>
									{harness === "all"
										? "All harnesses"
										: (AGENT_HARNESS_LABEL[harness] ?? harness)}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All harnesses</SelectItem>
								{harnesses.map((value) => (
									<SelectItem key={value} value={value}>
										{AGENT_HARNESS_LABEL[value] ?? value}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Toolbar>
				}
				toolbar={
					<SearchInput
						aria-label="Search sessions"
						placeholder="Search by session or task"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
						containerClassName="w-full lg:max-w-md"
					/>
				}
			>
				{totalsText ? (
					<Text
						as="p"
						role="caption"
						tone="secondary"
						aria-label="Today’s delegation totals"
					>
						{totalsText}
					</Text>
				) : null}
				{discovered.isError && !discovered.data ? (
					<LoadError
						title="Sessions from your computers unavailable"
						error={discovered.error}
						onRetry={() => void discovered.refetch()}
						retrying={discovered.isFetching}
					/>
				) : null}
				{query.isError && !data ? (
					<LoadError
						title="Agent sessions unavailable"
						error={query.error}
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : (
					<AgentSessionsTable
						rows={rows}
						isLoading={!data}
						filtered={filtered}
						projectNames={projectNames}
						sessionControls={sessionControls}
						now={now}
						onInspect={openInspect}
					/>
				)}
			</ListLayout>
			<Collapsible>
				<CollapsibleDefaultTrigger>Decision context</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<DeckAttentionMetrics />
				</CollapsibleDefaultContent>
			</Collapsible>
			<Sheet open={inspectOpen} onOpenChange={setInspectOpen}>
				<SheetContent size="xl">
					<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
						<SheetTitle className="wrap-anywhere">
							{inspectView?.title}
						</SheetTitle>
						<SheetDescription className="wrap-anywhere">
							{inspect?.view === "run" ? "Run" : "Details"}
							{inspectView?.meta ? ` · ${inspectView.meta}` : ""}
						</SheetDescription>
					</SheetHeader>
					<div className="px-4 py-4 sm:px-6 sm:py-5">
						{inspect?.view === "run" && inspect.session.workItemId ? (
							<ChatSessionRun
								session={inspect.session}
								workItemId={inspect.session.workItemId}
							/>
						) : inspect?.session.host ? (
							<DiscoveredSessionDetails
								session={inspect.session}
								host={inspect.session.host}
							/>
						) : inspect ? (
							<SessionDetails session={inspect.session} />
						) : null}
					</div>
				</SheetContent>
			</Sheet>
		</PageShell>
	);
}
