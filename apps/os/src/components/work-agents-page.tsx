import {
	WorkReadFailure,
	WorkEmpty,
} from "@/components/work-surface-primitives";
import {
	WorkActorAvatar,
	WorkActorOwnerContext,
} from "@/components/work-actor-avatar";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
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
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { Fragment, useContext, useId, useMemo, useState } from "react";
import type { AgentsConfig } from "@tedix/api-contract/schemas/os-session-apps";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LayerCard, LayerCardPrimary } from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	PageHeader,
	PageHeading,
	PageTitle,
	PageDescription,
	PageSection,
	PageToolbar,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Toolbar } from "@/components/kumo/toolbar";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import {
	projectListQueryOptions,
	workAgentSessionsQueryOptions,
} from "@/lib/os-query-options";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { ChatSessionRun } from "@/components/chat-session-run";

type AgentSessionList = z.output<typeof ListWorkAgentSessionsResultSchema>;
type AgentSession = AgentSessionList["sessions"][number];
type BoardState = Exclude<
	z.output<typeof WorkAgentSessionEffectiveStateSchema>,
	"ended"
>;

/** Board order: what needs the owner first, quiet sessions last. */
export const AGENT_BOARD_SECTIONS: readonly {
	state: BoardState;
	title: string;
	count: string;
}[] = [
	{
		state: "needs_you",
		title: ATTENTION_COPY.waiting,
		count: ATTENTION_COPY.waiting,
	},
	{
		state: "error",
		title: ATTENTION_COPY.blocked,
		count: ATTENTION_COPY.blocked,
	},
	{ state: "done", title: ATTENTION_COPY.done, count: ATTENTION_COPY.done },
	{
		state: "working",
		title: ATTENTION_COPY.running,
		count: ATTENTION_COPY.running,
	},
	{
		state: "idle",
		title: ATTENTION_COPY.inactive,
		count: ATTENTION_COPY.inactive,
	},
];

export const AGENT_HARNESS_LABEL: Record<string, string> = {
	"claude-code": ATTENTION_COPY.local_claude,
	codex: ATTENTION_COPY.local_codex,
	"thread-host": "Local · Thread host",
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

const URGENCY = new Map(
	AGENT_BOARD_SECTIONS.map((section, index) => [section.state, index]),
);

export const NO_PROJECT_TITLE = "No project";

export type AgentProjectGroup = {
	projectId: string | null;
	title: string;
	sessions: AgentSession[];
	idle: AgentSession[];
};

/**
 * Board groups: one per project, ordered by each project's most urgent
 * session, with unbound sessions last. Rows keep the urgency order inside a
 * group; idle rows are split out so the board can collapse them.
 */
export function groupAgentSessions(
	sessions: readonly AgentSession[],
	projectNames: ReadonlyMap<string, string> = new Map(),
	includeEnded = false,
): AgentProjectGroup[] {
	const ordered = sessions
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
	const groups = new Map<string | null, AgentProjectGroup>();
	for (const session of ordered) {
		const projectId = session.projectId;
		let group = groups.get(projectId);
		if (!group) {
			group = {
				projectId,
				title:
					projectId === null
						? NO_PROJECT_TITLE
						: (projectNames.get(projectId) ?? "Project unavailable"),
				sessions: [],
				idle: [],
			};
			groups.set(projectId, group);
		}
		(session.effectiveState === "idle" ? group.idle : group.sessions).push(
			session,
		);
	}
	const unbound = groups.get(null);
	groups.delete(null);
	return unbound ? [...groups.values(), unbound] : [...groups.values()];
}

export function laneDailyTotals(sessions: readonly AgentSession[], now: Date) {
	const day = (at: string) => new Date(at).toLocaleDateString("en-CA");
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

const cost = (value: number) =>
	new Intl.NumberFormat(undefined, {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 4,
	}).format(value);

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
		parts.push(`${cost(totals.cost)} estimated`);
	}
	if (totals.successRate !== null) {
		parts.push(`${Math.round(totals.successRate * 100)}% executor success`);
	}
	return `Today: ${parts.join(" · ")}`;
}

function AgentSessionRow({
	session,
	now,
	sessionControls,
}: {
	session: AgentSession;
	now: Date;
	sessionControls?: boolean;
}) {
	useOsFormattingPreferences();
	const detailsId = useId();
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [opened, setOpened] = useState<AgentSession | null>(null);
	const lane = session.telemetry;
	const state = session.effectiveState;
	const ownerId = useContext(WorkActorOwnerContext);
	const executor = lane?.executor ?? session.harness;
	const harnessLabel = AGENT_HARNESS_LABEL[executor] ?? executor;
	const cleanLabel = session.label.trim();
	const sessionTitle = cleanLabel || harnessLabel;
	const sessionMeta = [
		cleanLabel
			? sessionControls && session.harness === "tedi"
				? "Hosted · Tedi"
				: harnessLabel
			: null,
		sessionControls ? lane?.provider : null,
		lane?.model?.trim() || null,
		lane?.reasoningEffort ? `${lane.reasoningEffort} reasoning` : null,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");

	const taskTitle = session.workItemTitle?.trim() || null;
	const hasTask = Boolean(session.workItemId);

	const brief = session.brief || lane?.brief || session.summary;
	const activityLine =
		brief
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean) ?? "";
	const laneFacts = lane
		? [
				lane.outcome,
				lane.usage
					? `${formatCount(lane.usage.input + lane.usage.output)} tokens`
					: null,
				lane.estimatedCostUsd !== null
					? `${cost(lane.estimatedCostUsd)} estimated`
					: null,
			].filter((part): part is string => Boolean(part))
		: [];
	const hasActivity = Boolean(
		activityLine || laneFacts.length > 0 || lane?.lesson || lane,
	);
	const toolEntries = lane ? Object.entries(lane.tools) : [];

	return (
		<Fragment>
			<TableRow
				data-agent-state={state}
				className={cn(ROW_TINT[state as BoardState])}
			>
				<TableCell label="State" className="align-top">
					<AgentStateBadge
						state={state}
						lastSeenAt={session.lastEventAt}
						now={now}
					/>
				</TableCell>
				<TableCell label="Session" className="align-top whitespace-normal">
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
								harness: executor,
							}}
							name={harnessLabel}
						/>
						<div className="grid min-w-0 flex-1 gap-0.5">
							{sessionControls && session.workItemId ? (
								<Button
									type="button"
									size="xs"
									variant="ghost"
									aria-expanded={opened !== null}
									aria-controls={opened ? `${detailsId}-run` : undefined}
									className="min-w-0 justify-start"
									title={sessionTitle}
									onClick={() =>
										setOpened((current) => (current ? null : session))
									}
								>
									<span className="truncate">{sessionTitle}</span>
								</Button>
							) : (
								<Text
									as="span"
									role="body"
									tone="strong"
									truncate
									title={sessionTitle}
								>
									{sessionTitle}
								</Text>
							)}
							{sessionMeta ? (
								<Text
									as="span"
									role="caption"
									tone="secondary"
									truncate
									title={sessionMeta}
								>
									{sessionMeta}
								</Text>
							) : null}
						</div>
					</div>
				</TableCell>
				<TableCell
					label={hasTask ? "Task" : undefined}
					className={cn(
						"align-top whitespace-normal",
						!hasTask && "max-sm:hidden!",
					)}
				>
					{session.workItemId ? (
						<Link
							variant="record"
							href={`/work/items/${session.workItemId}`}
							className="max-w-full min-w-0 font-medium type-tedix-body"
							title={taskTitle ?? undefined}
						>
							<span className="block min-w-0 truncate">
								{taskTitle ?? `Work ${session.workItemId.slice(0, 8)}`}
							</span>
						</Link>
					) : null}
				</TableCell>
				<TableCell
					label={hasActivity ? "Last activity" : undefined}
					className={cn(
						"align-top whitespace-normal",
						!hasActivity && "max-sm:hidden!",
					)}
				>
					{hasActivity ? (
						<div className="grid min-w-0 gap-1">
							{activityLine ? (
								<Text
									as="p"
									role="body"
									tone="secondary"
									className="min-w-0 truncate"
									title={brief}
								>
									{activityLine}
								</Text>
							) : null}
							{laneFacts.length > 0 ? (
								<Text as="p" role="caption" tone="secondary" truncate>
									{laneFacts.join(" · ")}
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
							{lane ? (
								<div>
									<Button
										type="button"
										size="xs"
										variant="ghost"
										icon={
											detailsOpen ? (
												<CaretDown aria-hidden size={14} className="shrink-0" />
											) : (
												<CaretRight
													aria-hidden
													size={14}
													className="shrink-0"
												/>
											)
										}
										className="-ms-2"
										aria-expanded={detailsOpen}
										aria-controls={detailsOpen ? detailsId : undefined}
										onClick={() => setDetailsOpen((open) => !open)}
									>
										{detailsOpen ? "Hide details" : "Details"}
									</Button>
								</div>
							) : null}
						</div>
					) : null}
				</TableCell>
				<TableCell label="Last report" className="align-top sm:text-right">
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="tabular-nums"
					>
						<time
							dateTime={session.lastEventAt}
							title={absoluteTime(session.lastEventAt)}
						>
							{relativeTime(session.lastEventAt, now)}
						</time>
					</Text>
				</TableCell>
			</TableRow>
			{lane && detailsOpen ? (
				<TableRow className="hover:bg-transparent">
					<TableCell
						colSpan={5}
						className="whitespace-normal bg-kumo-recessed/50 max-sm:block"
					>
						<div id={detailsId} className="grid gap-1.5 py-1">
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
								{lane.finishedAt
									? ` · Finished ${absoluteTime(lane.finishedAt)}`
									: ""}
								{lane.shas.length > 0
									? ` · ${lane.shas.length} reported ${lane.shas.length === 1 ? "commit" : "commits"}`
									: ""}
								{lane.workItems.length > 0
									? ` · ${lane.workItems.length} ${lane.workItems.length === 1 ? "task" : "tasks"} touched`
									: ""}
								{" · "}
								{lane.source === "import"
									? "Imported observation"
									: "Executor observation"}
							</Text>
						</div>
					</TableCell>
				</TableRow>
			) : null}
			{opened?.workItemId ? (
				<TableRow>
					<TableCell
						id={`${detailsId}-run`}
						colSpan={5}
						className="whitespace-normal"
					>
						<ChatSessionRun session={opened} workItemId={opened.workItemId} />
					</TableCell>
				</TableRow>
			) : null}
		</Fragment>
	);
}

function SessionsTable({
	ariaLabel,
	sessions,
	now,
	sessionControls,
}: {
	ariaLabel: string;
	sessions: readonly AgentSession[];
	now: Date;
	sessionControls?: boolean;
}) {
	return (
		<LayerCard>
			<LayerCardPrimary className="p-0">
				<Table
					aria-label={ariaLabel}
					mobileLayout="stacked"
					className="w-full sm:table-fixed"
				>
					<TableHeader>
						<TableRow>
							<TableHead scope="col" className="sm:w-[10rem]">
								State
							</TableHead>
							<TableHead scope="col" className="sm:w-[22%]">
								Session
							</TableHead>
							<TableHead scope="col" className="sm:w-[24%]">
								Task
							</TableHead>
							<TableHead scope="col">Last activity</TableHead>
							<TableHead scope="col" className="sm:w-[7.5rem] sm:text-right">
								Last report
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{sessions.map((session) => (
							<AgentSessionRow
								key={session.id}
								session={session}
								now={now}
								sessionControls={sessionControls}
							/>
						))}
					</TableBody>
				</Table>
			</LayerCardPrimary>
		</LayerCard>
	);
}

export function WorkAgentsBoard({
	includeEnded = false,
	expandIdle = false,
	data,
	projectNames,
	sessionControls,
	now = new Date(),
}: {
	data: AgentSessionList;
	includeEnded?: boolean;
	expandIdle?: boolean;
	projectNames?: ReadonlyMap<string, string>;
	sessionControls?: boolean;
	now?: Date;
}) {
	const groups = groupAgentSessions(data.sessions, projectNames, includeEnded);
	const totalsText = formatMeasuredTotals(laneDailyTotals(data.sessions, now));
	if (!groups.length) {
		return (
			<WorkEmpty
				title="No agent sessions reporting"
				description={
					<>
						In the Tedix app, open Tedix → Set up this Mac… → Coding tools.
						Switch on “Show my Codex and Claude sessions in Tedix” for your
						project, then start a new session with the Tedix plugin enabled.
					</>
				}
			/>
		);
	}
	return (
		<>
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
			{groups.map((group) => (
				<PageSection key={group.projectId ?? "none"} aria-label={group.title}>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>
								{group.title} ({group.sessions.length + group.idle.length})
							</SectionTitle>
						</SectionHeading>
					</SectionHeader>
					{group.sessions.length ? (
						<SessionsTable
							ariaLabel={`${group.title} sessions`}
							sessions={group.sessions}
							now={now}
							sessionControls={sessionControls}
						/>
					) : null}
					{group.idle.length ? (
						expandIdle ? (
							<SessionsTable
								ariaLabel={`${group.title} idle sessions`}
								sessions={group.idle}
								now={now}
								sessionControls={sessionControls}
							/>
						) : (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									{ATTENTION_COPY.inactive} ({group.idle.length})
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<SessionsTable
										ariaLabel={`${group.title} idle sessions`}
										sessions={group.idle}
										now={now}
										sessionControls={sessionControls}
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
						)
					) : null}
				</PageSection>
			))}
		</>
	);
}

export function sessionHarnesses(
	sessions: readonly { harness: string }[],
	configured?: readonly string[],
): string[] {
	return configured
		? [...configured]
		: [...new Set(sessions.map((row) => row.harness))].sort();
}

export function AgentsApp({
	config,
	sessionControls,
}: {
	config: AgentsConfig;
	sessionControls?: boolean;
}) {
	const [project, setProject] = useState("all");
	const [state, setState] = useState("all");
	const [harness, setHarness] = useState("all");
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
							(session.harness === "thread-host" || session.harness === "tedi"),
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
	return (
		<div className="grid min-w-0 gap-4" data-workspace-app-entry="agents">
			<PageHeader>
				<PageHeading>
					<PageTitle>Sessions</PageTitle>
					<PageDescription>
						See which sessions are working, waiting or need your help.
					</PageDescription>
				</PageHeading>
				<Link href="/usage">View usage</Link>
			</PageHeader>
			<PageToolbar appearance="inline">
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
									? (projectNames.get(config.projectId) ?? "Configured project")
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
			</PageToolbar>
			{data ? (
				<WorkAgentsBoard
					data={data}
					projectNames={projectNames}
					includeEnded={includeEnded}
					expandIdle={state === "idle" || sessionControls}
					sessionControls={sessionControls}
				/>
			) : query.isError ? (
				<WorkReadFailure
					title="Agent sessions unavailable"
					error={query.error}
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : (
				<div aria-busy="true" aria-label="Loading">
					<ListSkeleton rows={3} rowClassName="h-10" />
				</div>
			)}
			<Collapsible>
				<CollapsibleDefaultTrigger>Decision context</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<DeckAttentionMetrics />
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

/** Filters affect rows, state counts and telemetry totals together. */
export function filterAgentSessions(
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
