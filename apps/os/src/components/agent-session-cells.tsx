import {
	ATTENTION_COPY,
	attentionCopy,
	inactiveSessionLabel,
} from "@tedix/api-contract/utils/attention-copy";
import type { WorkProjectContributorStateSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { useContext } from "react";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	WorkActorAvatar,
	WorkActorOwnerContext,
} from "@/components/work-actor-avatar";
import type {
	AgentSession,
	SessionView,
} from "@/components/agent-session-labels";
import { sessionCapabilities } from "@/lib/discovered-sessions";
import { formatCount } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

type AgentStateBadgeState = z.output<typeof WorkProjectContributorStateSchema>;

export const STATE_BADGE: Record<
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
	host,
	now = new Date(),
}: {
	state: AgentStateBadgeState;
	lastSeenAt?: string;
	host?: AgentSession["host"];
	reason?: string;
	now?: Date;
}) {
	const badge = STATE_BADGE[state];
	const label =
		state === "idle" && host?.state === "offline"
			? attentionCopy("offlineLastSeen", {
					when: relativeTime(host.lastSeenAt, now),
				})
			: state === "idle" && lastSeenAt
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

export function SessionOwner({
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

export type Inspect = { session: AgentSession; view: "details" | "run" };

export function SessionIdentity({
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
			{sessionControls && (session.host || session.workItemId) ? (
				<Button
					type="button"
					size="xs"
					variant="ghost"
					className="-ms-2 min-w-0 justify-start"
					title={view.title}
					onClick={() =>
						onInspect({ session, view: session.host ? "details" : "run" })
					}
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

export function SessionActivity({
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

export const hasRowActions = (session: AgentSession) =>
	Boolean(session.workItemId || session.telemetry || session.host);

export function SessionRowActions({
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
			{sessionControls && session.workItemId && !session.host ? (
				<DropdownMenuItem onClick={() => onInspect({ session, view: "run" })}>
					Show run
				</DropdownMenuItem>
			) : null}
			{session.telemetry || session.host ? (
				<DropdownMenuItem
					onClick={() => onInspect({ session, view: "details" })}
				>
					Show details
				</DropdownMenuItem>
			) : null}
		</>
	);
}

/** A session a person started in a local agent app: what Tedix knows and can do. */
export function DiscoveredSessionDetails({
	session,
	host,
}: {
	session: AgentSession;
	host: NonNullable<AgentSession["host"]>;
}) {
	const { read, reply } = sessionCapabilities(session);
	return (
		<div className="grid gap-4">
			<div className="grid gap-1.5">
				<Text role="body">
					{host.state === "unknown"
						? `Tedix cannot tell whether ${host.name} is online.`
						: `${host.name} is ${host.state}.`}{" "}
					Last seen {absoluteTime(host.lastSeenAt)}.
				</Text>
				<Text role="body">
					Last report from this session: {absoluteTime(session.lastEventAt)}.
				</Text>
				{session.summary ? <Text role="body">{session.summary}</Text> : null}
			</div>
			<div className="grid gap-1.5">
				<Text role="body">What Tedix can read: {read}</Text>
				<Text role="body">What Tedix can send: {reply}</Text>
				{session.effectiveState === "needs_you" ? (
					<Link href="/inbox">Open your inbox</Link>
				) : null}
			</div>
			<SessionDetails session={session} />
		</div>
	);
}

export function SessionDetails({ session }: { session: AgentSession }) {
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
