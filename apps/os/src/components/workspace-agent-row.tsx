import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { relativeTime } from "@/lib/time";
import {
	AGENT_RUN_STATE_LABELS,
	agentCountsLine,
	type WorkspaceAgent,
	type WorkspaceAgentRun,
} from "@/lib/workspace-agents";
import { EntityAvatar } from "@/shared/entity-avatar";

/** Runs listed under an opened agent. */
const RUNS_SHOWN = 10;

export function AgentRow({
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
					className="grid gap-2 border-t border-kumo-hairline px-3 py-3"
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
