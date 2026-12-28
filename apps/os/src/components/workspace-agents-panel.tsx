import { UserPlus } from "@phosphor-icons/react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { AgentRow } from "@/components/workspace-agent-row";
import { useWorkspaceAgents } from "@/components/workspace-agents-data";
import {
	WorkspacePaneHeader,
	WorkspacePaneSkeleton,
} from "@/components/workspace-pane";
import { WorkspaceShareDialog } from "@/components/workspace-dialogs-on-open";
import { workspaceDetailQueryOptions } from "@/lib/query-options/workspaces";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";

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
	const {
		agents,
		now,
		unknown,
		loading,
		empty,
		canInvite,
		tediReads,
		skillReads,
		runReads,
	} = useWorkspaceAgents(workspaceId, conversations);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [inviteWorkspaceId, setInviteWorkspaceId] = useState<string | null>(
		null,
	);
	const inviteOpen = inviteWorkspaceId === workspaceId;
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
					queries={tediReads}
				/>
				<AgentReadsError
					title="Couldn't load all scheduled skills"
					queries={skillReads}
				/>
				<AgentReadsError
					title="Couldn't load all skill runs"
					queries={runReads}
				/>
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
