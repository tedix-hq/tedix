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
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { absoluteTime } from "@/lib/time";
import { AgentRunCard } from "@/components/agent-run-card";
import { openInPanel, useChatPanel } from "@/components/chat-panel-context";
import { workspaceWorkOfferProjectsQueryOptions } from "@/lib/query-options/workspaces";
import { OperationPicker } from "@/components/operation-picker-on-demand";
import { workRunStateLabel } from "@/components/work-executor-labels";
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

const RUN_STATUS_LABELS = {
	proposed: "Waiting for acceptance",
	queued: "Queued",
	preparing: "Preparing to run",
	running: "Running",
	blocked: "Waiting",
	terminal: "Run ended",
};

/** A Work update written before the run's current state no longer describes it. */
export function reportPredatesStatus(
	card: ConversationWorkCard,
	reportedAt: string,
) {
	const status =
		card.status?.workItemId === card.workItemId ? card.status : undefined;
	if (!status?.progressAt || status.state === "running") return false;
	return Date.parse(reportedAt) < Date.parse(status.progressAt);
}

export function LinkedWorkCard({
	card,
	children,
	onResume,
}: {
	card: ConversationWorkCard;
	children?: React.ReactNode;
	onResume?: () => void;
}) {
	const proposed = card.disposition === "proposed";
	const status =
		!proposed && card.status?.workItemId === card.workItemId
			? card.status
			: undefined;
	const outcome = status ? status.outcome : card.attempt?.outcome;
	const landedUnverified = outcome === "landed_unverified";
	const checkPassed = card.check === "pass";
	const state =
		card.disposition === "completed"
			? landedUnverified && !checkPassed
				? "Work closed"
				: "Done"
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
	const attemptId = status ? status.attemptId : card.attempt?.id;
	const panel = useChatPanel();
	const [selectedRun, setSelectedRun] = useState<string>();
	const runOpen = Boolean(attemptId && selectedRun === attemptId);
	const runLabel = outcome
		? landedUnverified && checkPassed
			? "Change saved"
			: workRunStateLabel({ outcome, runtimeState: "terminal" })
		: status
			? RUN_STATUS_LABELS[status.state]
			: "Run status unknown";
	// Stored cards can still describe the original landing after its check passed.
	const verifiedLanding =
		card.disposition === "completed" && landedUnverified && checkPassed;
	// The card already says Done and holds the result, so status lines add nothing.
	const succeeded =
		card.disposition === "completed" &&
		outcome === "succeeded" &&
		!card.waiting &&
		status?.delivery !== "failed";
	const reason =
		card.waiting?.prompt ||
		(succeeded || (verifiedLanding && status?.delivery !== "failed")
			? undefined
			: status?.explanation);
	const showWaitReason =
		(!status && card.waiting) ||
		status?.state === "blocked" ||
		status?.state === "queued" ||
		status?.state === "preparing" ||
		(!status && card.disposition === "accepted" && !outcome);
	const terminal =
		card.disposition === "completed" || card.disposition === "cancelled";
	const canOpenRun =
		attemptId &&
		!terminal &&
		!outcome &&
		status?.attemptId === card.attempt?.id &&
		(status?.state === "running" || status?.reason === "runner_hold");
	return (
		<ChatCard
			title={
				<a
					href={`/work/items/${encodeURIComponent(card.workItemId)}`}
					onClick={
						attemptId
							? openInPanel(panel, {
									kind: "run",
									id: card.workItemId,
									title: card.title,
									executor: "",
								})
							: undefined
					}
				>
					{card.title}
				</a>
			}
			status={state}
			attention={Boolean(card.waiting || status?.state === "blocked")}
			aria-label="Linked task"
		>
			<div className="grid gap-1">
				{proposed || (!succeeded && (status || attemptId)) ? (
					<Text role="caption" tone="secondary">
						<span role="status">
							{proposed ? RUN_STATUS_LABELS.proposed : runLabel}
						</span>
					</Text>
				) : null}
				{!succeeded && status?.progress && status.progressAt ? (
					<Text role="caption" className="[overflow-wrap:anywhere]">
						{sanitizeUntrustedText(status.progress)} ·{" "}
						<time dateTime={status.progressAt}>
							{absoluteTime(status.progressAt)}
						</time>
					</Text>
				) : null}
				{card.landed && !landedUnverified ? (
					<Text role="caption">Change saved</Text>
				) : null}
				{card.check ? (
					<Text role="caption">
						Check · {checkLabels[card.check] ?? card.check}
					</Text>
				) : null}
				{showWaitReason || reason ? (
					<Text role="caption" className="[overflow-wrap:anywhere]">
						{reason ? sanitizeUntrustedText(reason) : "Wait reason unknown."}
					</Text>
				) : null}
				{status?.retryAt ? (
					<Text role="caption">
						Expected to start around{" "}
						<time dateTime={status.retryAt}>
							{absoluteTime(status.retryAt)}
						</time>
						.
					</Text>
				) : null}
				{status?.delivery === "failed" ? (
					<Text role="caption">Chat delivery failed.</Text>
				) : null}
				{!succeeded && status?.nextAction ? (
					<Text role="caption">{sanitizeUntrustedText(status.nextAction)}</Text>
				) : null}
				{!terminal && !canOpenRun && (
					<a
						className="type-tedix-caption underline"
						href={`/work/items/${encodeURIComponent(card.workItemId)}`}
					>
						Check task details
					</a>
				)}
				{canOpenRun ? (
					<div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							aria-expanded={runOpen}
							onClick={() => setSelectedRun(runOpen ? undefined : attemptId)}
						>
							Run controls
						</Button>
					</div>
				) : null}
				{canOpenRun && runOpen ? (
					<ul className="m-0 list-none p-0">
						<AgentRunCard
							key={attemptId}
							agentRun={{
								workItemId: card.workItemId,
								title: card.title,
								executor: "",
							}}
							selectedAttemptId={attemptId}
						/>
					</ul>
				) : null}
				{!terminal && onResume && (
					<div>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={onResume}
						>
							Resume in chat
						</Button>
					</div>
				)}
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
						Try again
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
					You don’t have permission to create tasks in this workspace’s linked
					projects.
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
						Create task
					</Button>
				</form>
			)}
		</ChatCard>
	);
}
