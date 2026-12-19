import { CaretDown, CaretRight, UserPlus } from "@phosphor-icons/react";
import {
	useQueries,
	useQuery,
	type UseQueryResult,
} from "@tanstack/react-query";
import { WORKSPACE_TEDI_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useContext, useEffect, useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { EntityAvatar } from "@/shared/entity-avatar";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import {
	WorkspacePaneHeader,
	WorkspacePaneSkeleton,
} from "@/components/workspace-pane";
import { WorkspaceShareDialog } from "@/components/workspace-share-dialog";
import {
	skillRunsQueryOptions,
	skillDetailQueryOptions,
} from "@/lib/query-options/skills";
import { isTediId, tediDetailQueryOptions } from "@/lib/query-options/tedis";
import {
	workspaceCollaboratorsQueryOptions,
	workspaceDetailQueryOptions,
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";
import { relativeTime } from "@/lib/time";
import {
	AGENT_RUN_STATE_LABELS,
	agentCountsLine,
	deriveWorkspaceAgents,
	type WorkspaceAgent,
	type WorkspaceAgentRun,
	type WorkspaceTedi,
} from "@/lib/workspace-agents";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

/** Each linked skill's newest runs read for its counts. */
const RUNS_READ = 30;
/** Runs listed under an opened agent. */
const RUNS_SHOWN = 10;
const MINUTE_MS = 60_000;

/**
 * A workspace's Agents view: one row per agent that works there, with how
 * many of its runs are working now, need a person, and ran today. Opening a
 * row lists its latest runs. Linked skills are read here; the runs an agent
 * started in the workspace chat come from the chat, which already has them.
 */
export function WorkspaceAgentsPanel({
	workspaceId,
	conversations,
	onOpenConversation,
	onMessageTedi,
}: {
	workspaceId: string;
	/** The workspace chat's conversations; the agent-started ones are runs. */
	conversations: readonly ConversationSummary[];
	onOpenConversation: (conversationId: string) => void;
	/** Starts a conversation addressed to a tedi; without it no Message button shows. */
	onMessageTedi?: (tediId: string) => void;
}) {
	const schedules = useQuery(workspaceSchedulesQueryOptions(workspaceId));
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const sharing = useQuery(workspaceCollaboratorsQueryOptions(workspaceId));
	const skillIds = useMemo(
		() => (schedules.data?.items ?? []).map((item) => item.skillId),
		[schedules.data?.items],
	);
	const skills = useQueries({ queries: skillIds.map(skillDetailQueryOptions) });
	const tediIdsBySkill = new Map(
		skillIds.map((id, at) => [id, skills[at]?.data?.entry?.tediId ?? null]),
	);
	const directory = useContext(WorkActorDirectoryContext);
	const runs = useQueries({
		queries: skillIds.map((skillId) => ({
			...skillRunsQueryOptions(skillId, undefined, RUNS_READ),
			refetchInterval: MINUTE_MS,
		})),
	});
	// "Today" and "5m ago" have to move on in a workspace where nothing changes.
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), MINUTE_MS);
		return () => clearInterval(timer);
	}, []);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

	const tediNames = new Map(
		(resources.data?.items ?? [])
			.filter(
				(row) =>
					row.providerId === WORKSPACE_TEDI_RESOURCE.providerId &&
					row.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType,
			)
			.map((row) => [row.providerResourceId, row.name]),
	);
	for (const collaborator of sharing.data?.collaborators ?? []) {
		if (collaborator.principalKind !== "tedi") continue;
		tediNames.set(
			collaborator.userId,
			collaborator.name ??
				tediNames.get(collaborator.userId) ??
				"Tedi profile unavailable",
		);
	}
	const tediIds = [
		...new Set([
			...tediNames.keys(),
			...[...tediIdsBySkill.values()].filter((id): id is string => Boolean(id)),
			...conversations.flatMap((row) =>
				row.startedBy?.kind === "tedi" && !row.archivedAt
					? [row.startedBy.id]
					: [],
			),
		]),
	];
	const profiles = useQueries({
		queries: tediIds.map((id) => ({
			...tediDetailQueryOptions(id),
			enabled: isTediId(id),
		})),
	});
	const tedis = new Map<string, WorkspaceTedi>(
		tediIds.map((id, at) => {
			const profile = profiles[at]?.data;
			const owner = profile?.ownerUserId
				? directory.get(`user:${profile.ownerUserId}`)?.name
				: null;
			return [
				id,
				{
					name:
						profile?.displayName ||
						profile?.name ||
						tediNames.get(id) ||
						"Tedi profile unavailable",
					avatar: profile?.avatar ?? null,
					owner: profile
						? profile.scope === "organization"
							? "Belongs to the organization"
							: profile.ownerUserId
								? owner
									? `Owned by ${owner}`
									: "Owned by a member"
								: "Owner unavailable"
						: "Owner unavailable",
				},
			];
		}),
	);
	const runsBySkill = new Map(
		skillIds.flatMap((skillId, at) => {
			const data = runs[at]?.data;
			return data ? [[skillId, data.runs] as const] : [];
		}),
	);
	// A skill whose runs did not load must not read as an agent with nothing on.
	const unknown = new Set(
		skillIds
			.filter((_, at) => !runs[at]?.data)
			.map((skillId) =>
				tediIdsBySkill.get(skillId)
					? `tedi:${tediIdsBySkill.get(skillId)}`
					: `skill:${skillId}`,
			),
	);
	const agents = deriveWorkspaceAgents({
		schedules: (schedules.data?.items ?? []).filter(
			(_, at) => skills[at]?.isSuccess,
		),
		runsBySkill,
		conversations,
		tedis,
		tediIdsBySkill,
		now,
	});
	const loading =
		agents.length === 0 &&
		(schedules.isPending ||
			resources.isPending ||
			sharing.isPending ||
			skills.some((row) => row.isPending));
	const empty =
		agents.length === 0 &&
		!loading &&
		!schedules.isError &&
		!resources.isError &&
		!sharing.isError &&
		!skills.some((row) => row.isError);
	const [inviteWorkspaceId, setInviteWorkspaceId] = useState<string | null>(
		null,
	);
	const inviteOpen = inviteWorkspaceId === workspaceId;
	const canInvite = sharing.data?.role === "build";
	const workspace = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: canInvite && (empty || inviteOpen),
	});
	const details = workspace.data?.workspace;

	return (
		<section
			aria-label="Workspace agents"
			className="min-h-0 min-w-0 flex-1 overflow-auto"
		>
			<WorkspacePaneHeader
				title="Agents"
				description="See what is running, what needs you, and what ran today."
			/>
			<div className="grid gap-2 p-4 md:p-6">
				<AgentReadsError
					title="Couldn't load all linked tedis"
					queries={[resources, sharing]}
				/>
				<AgentReadsError
					title="Couldn't load all scheduled skills"
					queries={[schedules, ...skills]}
				/>
				<AgentReadsError title="Couldn't load all skill runs" queries={runs} />
				{loading ? (
					<WorkspacePaneSkeleton label="Loading workspace agents" />
				) : empty ? (
					<Empty
						appearance="quiet"
						title="No agents work in this workspace yet"
					>
						{canInvite && !workspace.isError && (
							<Button
								size="sm"
								loading={workspace.isPending}
								onClick={() => setInviteWorkspaceId(workspaceId)}
							>
								<UserPlus size={16} aria-hidden />
								Invite a tedi
							</Button>
						)}
					</Empty>
				) : (
					<ul className="m-0 grid list-none gap-2 p-0" aria-label="Agents">
						{agents.map((agent) => (
							<AgentRow
								key={agent.key}
								agent={agent}
								countsUnknown={unknown.has(agent.key)}
								expanded={open.has(agent.key)}
								now={now}
								onOpenConversation={onOpenConversation}
								onMessageTedi={onMessageTedi}
								onToggle={() =>
									setOpen((current) => {
										const next = new Set(current);
										if (!next.delete(agent.key)) next.add(agent.key);
										return next;
									})
								}
							/>
						))}
					</ul>
				)}
				{empty && canInvite && workspace.isError && (
					<LoadError
						title="Couldn't load the workspace invitation"
						error={workspace.error}
						retrying={workspace.isFetching}
						onRetry={() => void workspace.refetch()}
					/>
				)}
			</div>
			{inviteOpen && canInvite && details ? (
				<WorkspaceShareDialog
					key={workspaceId}
					workspaceId={workspaceId}
					workspaceName={details.name}
					visibility={details.visibility}
					open
					onOpenChange={(open) => {
						if (!open) setInviteWorkspaceId(null);
					}}
				/>
			) : null}
		</section>
	);
}

function AgentReadsError({
	title,
	queries,
}: {
	title: string;
	queries: readonly UseQueryResult<unknown, unknown>[];
}) {
	const failedReads = queries.filter((query) => query.isError);
	if (failedReads.length === 0) return null;

	return (
		<LoadError
			title={title}
			error={failedReads[0]?.error}
			retrying={failedReads.every((query) => query.isFetching)}
			onRetry={() =>
				Promise.all(
					failedReads.map((query) => query.refetch({ cancelRefetch: false })),
				)
			}
		/>
	);
}

function AgentRow({
	agent,
	countsUnknown,
	expanded,
	now,
	onOpenConversation,
	onMessageTedi,
	onToggle,
}: {
	agent: WorkspaceAgent;
	countsUnknown: boolean;
	expanded: boolean;
	now: Date;
	onOpenConversation: (conversationId: string) => void;
	onMessageTedi?: (tediId: string) => void;
	onToggle: () => void;
}) {
	const runsId = `workspace-agent-runs-${agent.key}`;
	const Caret = expanded ? CaretDown : CaretRight;
	return (
		<Surface
			render={<li data-workspace-agent={agent.key} />}
			className="min-w-0"
		>
			<Button
				aria-controls={expanded ? runsId : undefined}
				aria-expanded={expanded}
				className="w-full min-w-0 items-start justify-start gap-3 rounded-lg px-3 py-3 text-left font-normal!"
				multiline
				onClick={onToggle}
				type="button"
				variant="ghost"
			>
				<Caret
					aria-hidden
					className="mt-1 shrink-0 text-kumo-subtle"
					size={16}
				/>
				<EntityAvatar
					id={agent.tediId ?? agent.key}
					name={agent.name}
					kind={agent.tediId ? "tedi" : "app"}
					image={agent.avatar}
					className="size-9 shrink-0"
				/>
				<span className="grid min-w-0 flex-1 gap-0.5">
					<Text as="span" role="body" weight="medium" className="wrap-anywhere">
						{agent.name}
					</Text>
					{agent.detail ? (
						<Text as="span" role="label" tone="secondary">
							{agent.detail}
						</Text>
					) : null}
					<Text as="span" role="label" tone="secondary" data-agent-counts>
						{countsUnknown
							? "Its runs could not be loaded"
							: agent.runs.length === 0
								? "Has not run yet"
								: agentCountsLine(agent)}
					</Text>
				</span>
				{agent.needsYou > 0 ? (
					<Badge className="shrink-0" variant="warning">
						Needs you
					</Badge>
				) : null}
				{agent.lastActiveAt ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="shrink-0 whitespace-nowrap"
					>
						{relativeTime(agent.lastActiveAt, now)}
					</Text>
				) : null}
			</Button>
			{/* Indented to start under the name, past the caret and avatar. */}
			{agent.tediId ? (
				<div className="flex flex-wrap items-center gap-3 pr-3 pb-3 pl-19.5">
					<Link
						href={agent.profileHref!}
						variant="navigation"
						aria-label={`View ${agent.name} profile`}
					>
						View profile
					</Link>
					{onMessageTedi ? (
						<Button
							size="sm"
							variant="secondary"
							aria-label={`Message ${agent.name}`}
							onClick={() => onMessageTedi(agent.tediId!)}
						>
							Message
						</Button>
					) : null}
				</div>
			) : null}
			{expanded ? (
				<div
					className="grid gap-2 border-t border-kumo-line px-3 py-3"
					id={runsId}
				>
					{agent.runs.length === 0 ? (
						<Text as="p" role="label" tone="secondary" className="m-0">
							{countsUnknown
								? "Run details are unavailable."
								: "Its runs show here once it has run."}
						</Text>
					) : (
						<ul
							className="m-0 grid list-none gap-1 p-0"
							aria-label={`Latest runs of ${agent.name}`}
						>
							{agent.runs.slice(0, RUNS_SHOWN).map((run) => (
								<RunRow
									key={run.key}
									run={run}
									now={now}
									onOpenConversation={onOpenConversation}
								/>
							))}
						</ul>
					)}
					{agent.skills.map((skill) => (
						<Link
							key={skill.id}
							className="w-fit"
							variant="navigation"
							href={skill.href}
						>
							{skill.name} · See all runs
						</Link>
					))}
				</div>
			) : null}
		</Surface>
	);
}

function RunRow({
	run,
	now,
	onOpenConversation,
}: {
	run: WorkspaceAgentRun;
	now: Date;
	onOpenConversation: (conversationId: string) => void;
}) {
	// A run that waits for a person opens where its request can be answered.
	const action = run.state === "needs_you" ? "Review" : "Open";
	const open = run.open;
	return (
		<li
			className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
			data-agent-run={run.key}
			data-agent-run-state={run.state}
		>
			<Badge
				className="shrink-0"
				variant={
					run.state === "needs_you"
						? "warning"
						: run.state === "failed"
							? "error"
							: "outline"
				}
			>
				{AGENT_RUN_STATE_LABELS[run.state]}
			</Badge>
			<Text as="span" role="body" className="min-w-0 flex-1 truncate">
				{run.title}
			</Text>
			{run.at ? (
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="shrink-0 whitespace-nowrap"
				>
					{relativeTime(run.at, now)}
				</Text>
			) : null}
			{open.type === "conversation" ? (
				<Button
					aria-label={`${action} ${run.title}`}
					onClick={() => onOpenConversation(open.conversationId)}
					size="xs"
					variant={run.state === "needs_you" ? "secondary" : "ghost"}
				>
					{action}
				</Button>
			) : (
				<Link
					aria-label={`${action} ${run.title}`}
					className="shrink-0"
					href={open.href}
					variant="navigation"
				>
					{action}
				</Link>
			)}
		</li>
	);
}
