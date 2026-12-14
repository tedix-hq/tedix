import {
	ATTENTION_COPY,
	attentionCopy,
	inactiveSessionLabel,
} from "@tedix/api-contract/utils/attention-copy";
import { useQuery } from "@tanstack/react-query";
import { WorkAgentSessionEffectiveStateSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type {
	ListWorkAgentSessionsResultSchema,
	WorkProjectContributorStateSchema,
} from "@tedix/api-contract/schemas/work-agent-sessions";
import { useContext, useMemo, useState } from "react";
import type { AgentsConfig } from "@tedix/api-contract/schemas/os-session-apps";
import type * as z from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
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
	WorkActorAvatar,
	WorkActorOwnerContext,
} from "@/components/work-actor-avatar";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import { ChatSessionRun } from "@/components/chat-session-run";
import { RunnersNowBlock } from "@/components/runners-now-block";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { workAgentSessionsQueryOptions } from "@/lib/query-options/work-operations";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	formatCount,
	formatPercent,
	formatUsd,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime, dayKey } from "@/lib/time";
import { cn } from "@/lib/utils";

type AgentSessionList = z.output<typeof ListWorkAgentSessionsResultSchema>;
type AgentSession = AgentSessionList["sessions"][number];
type BoardState = Exclude<
	z.output<typeof WorkAgentSessionEffectiveStateSchema>,
	"ended"
>;

export const AGENT_HARNESS_LABEL: Record<string, string> = {
	"claude-code": ATTENTION_COPY.local_claude,
	codex: ATTENTION_COPY.local_codex,
	t3: "Local · T3",
	cursor: "Local · Cursor",
	antigravity: "Local · Antigravity",
	opencode: "Local · OpenCode",
	devin: ATTENTION_COPY.local_devin,
	tedi: "Tedi",
	skill: "Skill",
};

type AgentStateBadgeState = z.output<typeof WorkProjectContributorStateSchema>;

const STATE_BADGE: Record<
	AgentStateBadgeState,
	{
		label: string;
		variant: "warning" | "error" | "success" | "info" | "secondary";
	}
> = {
	needs_you: { label: ATTENTION_COPY.waiting, variant: "warning" },
	error: { label: ATTENTION_COPY.blocked, variant: "error" },
	done: { label: ATTENTION_COPY.done, variant: "success" },
	working: { label: ATTENTION_COPY.running, variant: "info" },
	idle: { label: ATTENTION_COPY.inactive, variant: "secondary" },
	ended: { label: ATTENTION_COPY.ended, variant: "secondary" },
	unknown: { label: ATTENTION_COPY.unknown, variant: "secondary" },
};

/** One state badge for agent sessions, shared by the board and project contributors. */
export function AgentStateBadge({
	state,
	lastSeenAt,
	reason,
	now = new Date(),
}: {
	state: AgentStateBadgeState;
	lastSeenAt?: string;
	reason?: string;
	now?: Date;
}) {
	const badge = STATE_BADGE[state];
	const label =
		state === "idle" && lastSeenAt
			? inactiveSessionLabel(lastSeenAt, now)
			: state === "error" && reason
				? attentionCopy("blockedReason", { reason })
				: badge.label;
	// A blocked reason can be a sentence; it truncates instead of running
	// past a phone-width row.
	return (
		<Badge
			variant={badge.variant}
			className="max-w-full shrink-0"
			title={label}
		>
			<span className="min-w-0 truncate">{label}</span>
		</Badge>
	);
}

/** Only the two states that ask for a glance get colour; the rest stay neutral. */
const ROW_TINT: Partial<Record<BoardState, string>> = {
	needs_you: "bg-kumo-warning-tint",
	done: "bg-kumo-success-tint",
};

/** What needs the owner first, quiet sessions last. */
const URGENCY = new Map<BoardState, number>(
	(["needs_you", "error", "done", "working", "idle"] as const).map(
		(state, index) => [state, index],
	),
);

/** Rows in urgency order; sessions within a state keep the API's order. */
export function sortAgentSessions(
	sessions: readonly AgentSession[],
	includeEnded = false,
): AgentSession[] {
	return sessions
		.filter(
			(session) =>
				includeEnded || session.effectiveState !== "ended" || session.telemetry,
		)
		.map((session, index) => ({ session, index }))
		.sort(
			(a, b) =>
				(URGENCY.get(a.session.effectiveState as BoardState) ?? 0) -
					(URGENCY.get(b.session.effectiveState as BoardState) ?? 0) ||
				a.index - b.index,
		)
		.map(({ session }) => session);
}

export function laneDailyTotals(sessions: readonly AgentSession[], now: Date) {
	const day = (at: string) => dayKey(new Date(at).toISOString());
	const lanes = sessions.flatMap((s) =>
		s.telemetry && day(s.telemetry.startedAt) === day(now.toISOString())
			? [s.telemetry]
			: [],
	);
	const measured = lanes.filter((l) => l.usage !== null);
	const priced = lanes.filter((l) => l.estimatedCostUsd !== null);
	const settled = lanes.filter((l) => l.outcome !== null);
	return {
		lanes: lanes.length,
		measuredLanes: measured.length,
		pricedLanes: priced.length,
		tokens: measured.reduce((n, l) => n + l.usage!.input + l.usage!.output, 0),
		unmeasured: lanes.length - measured.length,
		cost: priced.reduce((n, l) => n + l.estimatedCostUsd!, 0),
		unpriced: lanes.length - priced.length,
		successRate: settled.length
			? settled.filter((l) => l.outcome === "succeeded").length / settled.length
			: null,
	};
}

function formatMeasuredTotals(
	totals: ReturnType<typeof laneDailyTotals>,
): string | null {
	const hasMeasured =
		totals.measuredLanes > 0 ||
		totals.pricedLanes > 0 ||
		totals.successRate !== null;
	if (!hasMeasured) return null;
	const parts: string[] = [];
	if (totals.lanes > 0) {
		parts.push(
			`${formatCount(totals.lanes)} ${totals.lanes === 1 ? "runner" : "runners"}`,
		);
	}
	if (totals.measuredLanes > 0) {
		parts.push(`${formatCount(totals.tokens)} measured tokens`);
	}
	if (totals.pricedLanes > 0) {
		parts.push(`${formatUsd(totals.cost)} estimated`);
	}
	if (totals.successRate !== null) {
		parts.push(`${formatPercent(totals.successRate)} run success`);
	}
	return `Today: ${parts.join(" · ")}`;
}
export function sessionHarnesses(
	sessions: readonly { harness: string }[],
	configured?: readonly string[],
): string[] {
	return configured
		? [...configured]
		: [...new Set(sessions.map((row) => row.harness))].sort();
}

/** What a row shows about one session, derived once for table and phone. */
function describeSession(
	session: AgentSession,
	projectNames: ReadonlyMap<string, string>,
	sessionControls?: boolean,
) {
	const lane = session.telemetry;
	const executor = lane?.executor ?? session.harness;
	const harnessLabel = AGENT_HARNESS_LABEL[executor] ?? executor;
	const cleanLabel = session.label.trim();
	const title = cleanLabel || harnessLabel;
	const meta = [
		cleanLabel
			? sessionControls && session.harness === "tedi"
				? "Hosted · Tedi"
				: harnessLabel
			: null,
		session.projectId ? projectNames.get(session.projectId) : null,
		sessionControls ? lane?.provider : null,
		lane?.model?.trim() || null,
		lane?.reasoningEffort ? `${lane.reasoningEffort} reasoning` : null,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	const brief = session.brief || lane?.brief || session.summary;
	const activityLine =
		brief
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean) ?? "";
	const facts = lane
		? [
				lane.outcome,
				lane.usage
					? `${formatCount(lane.usage.input + lane.usage.output)} tokens`
					: null,
				lane.estimatedCostUsd !== null
					? `${formatUsd(lane.estimatedCostUsd)} estimated`
					: null,
			].filter((part): part is string => Boolean(part))
		: [];
	return {
		executor,
		harnessLabel,
		title,
		meta,
		brief,
		activityLine,
		facts,
		taskTitle: session.workItemTitle?.trim() || null,
	};
}

type SessionView = ReturnType<typeof describeSession>;

function SessionOwner({
	session,
	view,
}: {
	session: AgentSession;
	view: SessionView;
}) {
	const ownerId = useContext(WorkActorOwnerContext);
	return (
		<div className="flex min-w-0 items-center gap-2">
			<WorkActorAvatar
				actor={{
					type:
						session.harness === "codex" ||
						session.harness === "claude-code" ||
						session.harness === "devin"
							? "user"
							: "system",
					id: ownerId,
					harness: view.executor,
				}}
				name={view.harnessLabel}
			/>
			<Text
				as="span"
				role="body"
				tone="secondary"
				truncate
				title={view.harnessLabel}
			>
				{view.harnessLabel}
			</Text>
		</div>
	);
}

type Inspect = { session: AgentSession; view: "details" | "run" };

function SessionIdentity({
	session,
	view,
	sessionControls,
	onInspect,
}: {
	session: AgentSession;
	view: SessionView;
	sessionControls?: boolean;
	onInspect: (inspect: Inspect) => void;
}) {
	return (
		<div className="grid min-w-0 gap-0.5">
			{sessionControls && session.workItemId ? (
				<Button
					type="button"
					size="xs"
					variant="ghost"
					className="-ms-2 min-w-0 justify-start"
					title={view.title}
					onClick={() => onInspect({ session, view: "run" })}
				>
					<span className="truncate">{view.title}</span>
				</Button>
			) : (
				<Text as="span" role="body" tone="strong" truncate title={view.title}>
					{view.title}
				</Text>
			)}
			{view.meta ? (
				<Text
					as="span"
					role="caption"
					tone="secondary"
					truncate
					title={view.meta}
				>
					{view.meta}
				</Text>
			) : null}
			{session.workItemId ? (
				<Link
					variant="record"
					href={`/work/items/${session.workItemId}`}
					className="max-w-full min-w-0 type-tedix-caption"
					title={view.taskTitle ?? undefined}
				>
					<span className="block min-w-0 truncate">
						{view.taskTitle ?? `Work ${session.workItemId.slice(0, 8)}`}
					</span>
				</Link>
			) : null}
		</div>
	);
}

function SessionActivity({
	session,
	view,
	now,
}: {
	session: AgentSession;
	view: SessionView;
	now: Date;
}) {
	const lane = session.telemetry;
	return (
		<div className="grid min-w-0 gap-0.5">
			{view.activityLine ? (
				<Text
					as="p"
					role="body"
					tone="secondary"
					className="min-w-0 truncate"
					title={view.brief}
				>
					{view.activityLine}
				</Text>
			) : null}
			{view.facts.length > 0 ? (
				<Text as="p" role="caption" tone="secondary" truncate>
					{view.facts.join(" · ")}
				</Text>
			) : null}
			{lane?.lesson ? (
				<Text
					as="p"
					role="caption"
					tone="secondary"
					truncate
					title={lane.lesson}
				>
					What we learned: {lane.lesson}
				</Text>
			) : null}
			<Text as="span" role="caption" tone="secondary" className="tabular-nums">
				<time
					dateTime={session.lastEventAt}
					title={absoluteTime(session.lastEventAt)}
				>
					{relativeTime(session.lastEventAt, now)}
				</time>
			</Text>
		</div>
	);
}

const hasRowActions = (session: AgentSession) =>
	Boolean(session.workItemId || session.telemetry);

function SessionRowActions({
	session,
	sessionControls,
	onInspect,
}: {
	session: AgentSession;
	sessionControls?: boolean;
	onInspect: (inspect: Inspect) => void;
}) {
	return (
		<>
			{session.workItemId ? (
				<DropdownMenuLinkItem href={`/work/items/${session.workItemId}`}>
					Open task
				</DropdownMenuLinkItem>
			) : null}
			{sessionControls && session.workItemId ? (
				<DropdownMenuItem onClick={() => onInspect({ session, view: "run" })}>
					Show run
				</DropdownMenuItem>
			) : null}
			{session.telemetry ? (
				<DropdownMenuItem
					onClick={() => onInspect({ session, view: "details" })}
				>
					Show details
				</DropdownMenuItem>
			) : null}
		</>
	);
}

function SessionDetails({ session }: { session: AgentSession }) {
	const lane = session.telemetry;
	if (!lane) return null;
	const toolEntries = Object.entries(lane.tools);
	return (
		<div className="grid gap-1.5">
			{lane.brief ? <Text role="body">Asked: {lane.brief}</Text> : null}
			{lane.finalMessage ? (
				<Text role="body">Result: {lane.finalMessage}</Text>
			) : null}
			{toolEntries.length > 0 ? (
				<Text role="body">
					Tools:{" "}
					{toolEntries
						.map(([name, count]) => `${name} (${formatCount(count)})`)
						.join(", ")}
				</Text>
			) : null}
			{lane.usage ? (
				<Text role="body">
					Input {formatCount(lane.usage.input)}, cached{" "}
					{formatCount(lane.usage.cached)}, output{" "}
					{formatCount(lane.usage.output)}, reasoning{" "}
					{formatCount(lane.usage.reasoning)}.
				</Text>
			) : null}
			<Text role="caption" tone="secondary">
				Started {absoluteTime(lane.startedAt)}
				{lane.finishedAt ? ` · Finished ${absoluteTime(lane.finishedAt)}` : ""}
				{lane.shas.length > 0
					? ` · ${lane.shas.length} reported ${lane.shas.length === 1 ? "commit" : "commits"}`
					: ""}
				{lane.workItems.length > 0
					? ` · ${lane.workItems.length} ${lane.workItems.length === 1 ? "task" : "tasks"} touched`
					: ""}
				{" · "}
				{lane.source === "import" ? "Imported observation" : "Agent activity"}
			</Text>
		</div>
	);
}

const NO_SESSIONS_HELP =
	"In the Tedix app, open Settings → This Mac → Advanced. Switch on “Show my sessions in Tedix” for your project, then start a new session with the Tedix plugin enabled.";

export function AgentsApp(props: Parameters<typeof AgentSessionsBoard>[0]) {
	const context = useOsOperationalContext();
	if (context.data?.panelAccess?.agentSessions === true) {
		return <AgentSessionsBoard {...props} />;
	}
	return (
		<PageShell width="xl" data-workspace-app-entry="agents" title="Sessions">
			<Text tone="secondary">
				{context.isPending
					? "Checking access…"
					: "Agent sessions are unavailable for this account."}
			</Text>
		</PageShell>
	);
}

function AgentSessionsBoard({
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

/** Filters affect rows, state counts and telemetry totals together. */
function filterAgentSessions(
	data: AgentSessionList,
	config: AgentsConfig,
	selected = { project: "all", state: "all", harness: "all" },
): AgentSessionList {
	const sessions = data.sessions.filter(
		(session) =>
			(!config.projectId || session.projectId === config.projectId) &&
			(!config.states || config.states.includes(session.effectiveState)) &&
			(!config.harnesses || config.harnesses.includes(session.harness)) &&
			(selected.project === "all" || session.projectId === selected.project) &&
			(selected.state === "all" || session.effectiveState === selected.state) &&
			(selected.harness === "all" || session.harness === selected.harness),
	);
	const counts: AgentSessionList["counts"] = {
		needs_you: 0,
		error: 0,
		done: 0,
		working: 0,
		idle: 0,
		ended: 0,
	};
	for (const session of sessions) counts[session.effectiveState] += 1;
	return { sessions, counts };
}
