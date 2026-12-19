import type {
	ConversationWorkCard,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import { ChatCard } from "@/components/workspace-chat-card";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { agentRunFromToolResult } from "@/lib/agent-run-result";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import {
	workItemDetailQueryOptions,
	workItemReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workspaceWorkOfferProjectsQueryOptions } from "@/lib/query-options/workspaces";
import { OperationPicker } from "@/components/work-operations-shared";
import { type ChatTurn } from "@/lib/workspace-chat-state";

export function launchedRuns(turn: ChatTurn) {
	return new Map(
		turn.steps.flatMap((step) => {
			if (step.tool !== "work.startRun" || step.status !== "ok") return [];
			const run = agentRunFromToolResult(step.result);
			return run ? [[run.workItemId, run] as const] : [];
		}),
	);
}

export function latestLinkedWork(turns: readonly ChatTurn[]) {
	const work = new Map<string, { card: ConversationWorkCard; seq: number }>();
	for (const turn of turns) {
		for (const [id, update] of Object.entries(turn.workCards ?? {})) {
			if (update.seq > (work.get(id)?.seq ?? -1)) work.set(id, update);
		}
	}
	return [...work.values()]
		.sort((a, b) => b.seq - a.seq)
		.map(({ card }) => card);
}

function LinkedWorkPickup({ workItemId }: { workItemId: string }) {
	const { data: detail } = useQuery({
		...workItemDetailQueryOptions(workItemId),
		refetchInterval: 30_000,
	});
	const { data: readiness, isError } = useQuery({
		...workItemReadinessQueryOptions(workItemId),
		refetchInterval: 30_000,
	});
	const item = detail?.workItem;
	const queued =
		readiness?.ready &&
		item?.executorType === "external_agent" &&
		item.dispatchState === "ready";
	const { data: health } = useQuery({
		...dispatcherHealthQueryOptions(),
		enabled: !!queued,
		refetchInterval: 30_000,
	});
	const problem = queued
		? health?.data
				.filter(
					(lane) =>
						lane.running &&
						!lane.stale &&
						lane.executor === item.executorId &&
						lane.duty?.kind !== "task",
				)
				.map(
					(lane) =>
						sharedRunnerProblem(lane.duty?.lastProblem ?? "") ??
						sharedRunnerProblem(lane.topReason?.reason ?? ""),
				)
				.find(Boolean)
		: undefined;
	const blocker = readiness?.reasons[0]?.detail;
	let status: string | undefined;
	if (readiness?.state === "already_running" || readiness?.state === "terminal")
		return null;
	if (blocker) status = sanitizeUntrustedText(blocker);
	else if (item?.dispatchState === "held") status = "On hold";
	else if (queued) {
		status =
			problem === "server"
				? "Queued · a computer reported a service problem"
				: problem === "sign_in"
					? "Queued · a computer reported a sign-in problem"
					: "Queued for a computer";
	} else if (item && !item.executorId) status = "Needs someone to run it";
	else if (isError) status = "Could not check why this task is waiting";

	return status ? (
		<Text role="caption" tone="secondary">
			{status}
		</Text>
	) : null;
}

export function LinkedWorkCard({
	card,
	children,
}: {
	card: ConversationWorkCard;
	children?: React.ReactNode;
}) {
	const state =
		card.disposition === "completed"
			? "Done"
			: card.disposition === "cancelled"
				? "Cancelled"
				: card.disposition === "accepted"
					? "Accepted"
					: "Proposed";
	const checkLabels: Record<string, string> = {
		pending: "Pending",
		pass: "Passed",
		fail: "Failed",
		cannot_judge: "Could not judge",
	};
	const attemptState = card.attempt?.outcome ?? card.attempt?.state;
	return (
		<ChatCard
			title={
				<a href={`/work/items/${encodeURIComponent(card.workItemId)}`}>
					{card.title}
				</a>
			}
			status={state}
			attention={!!card.waiting}
			aria-label="Linked Work Item"
		>
			<div className="grid gap-1">
				{card.disposition === "accepted" && !card.attempt && !card.waiting ? (
					<LinkedWorkPickup workItemId={card.workItemId} />
				) : null}
				{card.attempt ? (
					<Text role="caption" tone="secondary">
						Run {card.attempt.id.slice(0, 8)} ·{" "}
						{attemptState?.replaceAll("_", " ")}
					</Text>
				) : null}
				{card.landed ? <Text role="caption">Landed</Text> : null}
				{card.check ? (
					<Text role="caption">
						Check · {checkLabels[card.check] ?? card.check}
					</Text>
				) : null}
				{card.waiting ? (
					<>
						<Text role="label">Waiting on a person</Text>
						{card.waiting.prompt ? <Text>{card.waiting.prompt}</Text> : null}
					</>
				) : null}
				{children}
			</div>
		</ChatCard>
	);
}

export function WorkOfferCard({
	draft,
	workspaceId,
	onTrack,
}: {
	draft: TrackWorkDraft;
	workspaceId: string;
	onTrack?: (doneWhen: string, projectId: string) => void;
}) {
	const [editing, setEditing] = useState(false);
	const [doneWhen, setDoneWhen] = useState(draft.doneWhen);
	const [picked, setPicked] = useState<string | null>(null);
	const linked = useQuery({
		...workspaceWorkOfferProjectsQueryOptions(workspaceId),
		enabled: editing,
	});
	const projects = (linked.data?.items ?? []).map(({ id, name }) => ({
		value: id,
		label: name,
	}));
	const projectId =
		picked === null
			? projects[0]?.value
			: projects.find(({ value }) => value === picked)?.value;
	return (
		<ChatCard title={draft.title}>
			{!editing ? (
				<Button
					type="button"
					size="sm"
					onClick={() => setEditing(true)}
					disabled={!onTrack}
				>
					Track this as Work
				</Button>
			) : linked.isPending ? (
				<Skeleton className="h-8" role="status" aria-label="Loading projects" />
			) : linked.isError ? (
				<div className="grid gap-2">
					<Text role="caption">
						Could not load projects for this workspace.
					</Text>
					<Button
						size="sm"
						onClick={() => void linked.refetch()}
						disabled={linked.isFetching}
					>
						Retry
					</Button>
				</div>
			) : !linked.data.hasLinkedProjects ? (
				<Text role="caption">
					No projects are linked to this workspace. Open the{" "}
					<a href={`/workspace/${encodeURIComponent(workspaceId)}?pane=work`}>
						Work tab
					</a>{" "}
					and choose Link a project.
				</Text>
			) : projects.length === 0 ? (
				<Text role="caption">
					You don’t have permission to create Work Items in this workspace’s
					linked projects.
				</Text>
			) : (
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (projectId && doneWhen.trim()) onTrack?.(doneWhen, projectId);
					}}
				>
					<OperationPicker
						label="Project"
						options={projects}
						value={projectId ?? ""}
						onSelect={setPicked}
					/>
					<label className="grid gap-1">
						Done when
						<Textarea
							value={doneWhen}
							onChange={(event) => setDoneWhen(event.target.value)}
							maxLength={2000}
							required
						/>
					</label>
					<Button
						type="submit"
						size="sm"
						disabled={!onTrack || !doneWhen.trim() || !projectId}
					>
						Create Work Item
					</Button>
				</form>
			)}
		</ChatCard>
	);
}
