import { useQuery } from "@tanstack/react-query";
import { WorkAgentSessionEffectiveStateSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { useMemo, useState } from "react";
import type { AgentsConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { LoadError } from "@/components/kumo/alert";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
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
	type AgentSession,
	type BoardState,
} from "@/components/agent-session-labels";
import {
	AgentStateBadge,
	hasRowActions,
	SessionActivity,
	SessionDetails,
	SessionIdentity,
	SessionOwner,
	SessionRowActions,
	STATE_BADGE,
	type Inspect,
} from "@/components/agent-session-cells";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import { ChatSessionRun } from "@/components/chat-session-run";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { workAgentSessionsQueryOptions } from "@/lib/query-options/work-operations";
import { useOsFormattingPreferences } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Only the two states that ask for a glance get colour; the rest stay neutral. */
const ROW_TINT: Partial<Record<BoardState, string>> = {
	needs_you: "bg-kumo-warning-tint",
	done: "bg-kumo-success-tint",
};

const NO_SESSIONS_HELP =
	"In the Tedix app, open Settings → This Mac → Advanced. Switch on “Show my sessions in Tedix” for your project, then start a new session with the Tedix plugin enabled.";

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
	const query = useQuery(workAgentSessionsQueryOptions(includeEnded));
	const source =
		query.data && sessionControls
			? {
					...query.data,
					sessions: query.data.sessions.filter(
						(session) =>
							session.workItemId &&
							(session.harness === "t3" || session.harness === "tedi"),
					),
				}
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

	const columns: TableColumn<AgentSession>[] = [
		{
			header: "Session",
			width: "30%",
			accessor: (session) => (
				<SessionIdentity
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
					sessionControls={sessionControls}
					onInspect={openInspect}
				/>
			),
		},
		{
			header: "Status",
			width: "9rem",
			accessor: (session) => (
				<AgentStateBadge
					state={session.effectiveState}
					lastSeenAt={session.lastEventAt}
					now={now}
				/>
			),
		},
		{
			header: "Owner",
			width: "17%",
			accessor: (session) => (
				<SessionOwner
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
				/>
			),
		},
		{
			header: "Last activity",
			accessor: (session) => (
				<SessionActivity
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
					now={now}
				/>
			),
		},
	];

	return (
		<PageShell
			width="xl"
			data-workspace-app-entry="agents"
			title="Sessions"
			description="See which sessions are working, waiting or need your help."
			actions={<Link href="/usage">View usage</Link>}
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
				{query.isError && !data ? (
					<LoadError
						title="Agent sessions unavailable"
						error={query.error}
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : (
					<DataTable
						data={rows}
						columns={columns}
						rowKey="id"
						scrollLabel="Sessions"
						tableClassName="table-fixed"
						isLoading={!data}
						rowClassName={(session) =>
							cn(ROW_TINT[session.effectiveState as BoardState])
						}
						emptyTitle={
							filtered ? "No matching sessions" : "No agent sessions reporting"
						}
						emptyMessage={
							filtered
								? "Clear the search or filters to see more sessions."
								: NO_SESSIONS_HELP
						}
						rowActions={(session) =>
							hasRowActions(session) ? (
								<SessionRowActions
									session={session}
									sessionControls={sessionControls}
									onInspect={openInspect}
								/>
							) : null
						}
						rowActionsLabel={(session) =>
							`More actions for ${describeSession(session, projectNames, sessionControls).title}`
						}
						collectionLabel="Sessions"
						collectionItem={(session) => {
							const view = describeSession(
								session,
								projectNames,
								sessionControls,
							);
							return (
								<li
									data-agent-state={session.effectiveState}
									className={cn(
										"flex items-start gap-2 p-3",
										ROW_TINT[session.effectiveState as BoardState],
									)}
								>
									<div className="grid min-w-0 flex-1 gap-2">
										<SessionIdentity
											session={session}
											view={view}
											sessionControls={sessionControls}
											onInspect={openInspect}
										/>
										<div className="flex min-w-0 flex-wrap items-center gap-2">
											<AgentStateBadge
												state={session.effectiveState}
												lastSeenAt={session.lastEventAt}
												now={now}
											/>
											<SessionOwner session={session} view={view} />
										</div>
										<SessionActivity session={session} view={view} now={now} />
									</div>
									{hasRowActions(session) ? (
										<RowActionsMenu label={`More actions for ${view.title}`}>
											<SessionRowActions
												session={session}
												sessionControls={sessionControls}
												onInspect={openInspect}
											/>
										</RowActionsMenu>
									) : null}
								</li>
							);
						}}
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
						) : inspect ? (
							<SessionDetails session={inspect.session} />
						) : null}
					</div>
				</SheetContent>
			</Sheet>
		</PageShell>
	);
}
