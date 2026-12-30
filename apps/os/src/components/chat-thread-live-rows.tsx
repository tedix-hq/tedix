import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { Fragment } from "react";
import { WorkTraceCard } from "@/components/chat-tool-call-card";
import {
	mergeToolEvents,
	sortToolStates,
} from "@/components/chat-tool-call-state";
import {
	StreamedAssistantBubble,
	StreamedPhaseRow,
	StreamedRationaleRow,
} from "@/components/chat-streaming";
import { visibleOverlays } from "@/lib/overlay-state";
import { ChatAgentRunRow } from "@/components/chat-agent-run-row";
import { MachineActivity } from "@/components/machine-activity";
import { LiveDelegationCard } from "@/components/delegation-live-card";
import { HomeChildRunsPanel } from "@/components/home-child-runs-panel";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import type { useTediNames } from "@/lib/use-tedi-names";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";
import type { activeDelegations } from "@/components/chat-transcript";
import type { useChatRunControls } from "./use-chat-run-controls";
import type { useChatStream } from "./use-chat-stream";

/** In-flight assistant output for the current run: streamed overlays, the
 * tool trace, and machine activity and agent runs reported by the stream. */
export function ChatThreadStreamRows({
	stream,
	displayMessages,
	runSet,
	agentRuns,
	onRunInCloud,
}: {
	stream: ReturnType<typeof useChatStream>;
	displayMessages: HomeMessage[];
	runSet: HomeRunSet | undefined;
	agentRuns: ReturnType<typeof useChatAgentRuns>;
	onRunInCloud: (task: string, machine: string) => void;
}) {
	const { overlays, toolFramesRef } = stream;
	const tools = sortToolStates(
		mergeToolEvents([...toolFramesRef.current.values()]).values(),
	);
	return (
		<>
			{visibleOverlays(
				overlays,
				new Set(displayMessages.map((message) => message.id)),
				new Set(
					displayMessages
						.filter((message) => message.role === "assistant")
						.flatMap((message) => (message.runId ? [message.runId] : [])),
				),
				new Map(
					(runSet?.runs ?? []).flatMap((run) =>
						run.status === "failed" || run.status === "canceled"
							? [[run.id, run.status] as const]
							: [],
					),
				),
			).map((overlay) => (
				<Fragment key={overlay.key}>
					{/* The planner's provisional thinking line, above the
					    answer it precedes. Pre-spaced: it reserves its line for
					    the whole in-flight window, so nothing shifts when the
					    rationale arrives or when the answer supersedes it. */}
					{overlay.phase && !overlay.finalized ? (
						<StreamedRationaleRow
							rationale={overlay.rationale}
							done={overlay.text !== ""}
						/>
					) : null}
					{overlay.text ? (
						<StreamedAssistantBubble
							text={overlay.text}
							done={overlay.finalized}
						/>
					) : null}
					{overlay.phase && !overlay.finalized ? (
						<StreamedPhaseRow phase={overlay.phase} />
					) : null}
				</Fragment>
			))}
			{tools.length > 0 ? <WorkTraceCard tools={tools} /> : null}
			<MachineActivity
				actions={agentRuns.machineActions.fromStream}
				onRunInCloud={onRunInCloud}
			/>
			{agentRuns.fromStream.map((agentRun) => (
				<ChatAgentRunRow key={agentRun.workItemId} agentRun={agentRun} />
			))}
		</>
	);
}

/** Delegations still running, the child-run tree, and delegation errors. */
export function ChatThreadDelegationRows({
	liveDelegations,
	tediNames,
	agentRuns,
	runControls,
	onRunInCloud,
}: {
	liveDelegations: ReturnType<typeof activeDelegations>;
	tediNames: ReturnType<typeof useTediNames>;
	agentRuns: ReturnType<typeof useChatAgentRuns>;
	runControls: ReturnType<typeof useChatRunControls>;
	onRunInCloud: (task: string, machine: string) => void;
}) {
	const { cancelRun, restartDelegation, childRunTree, retryDelegation } =
		runControls;
	return (
		<>
			{liveDelegations.map((work) => (
				<Fragment key={work.childRunId ?? work.runId}>
					<LiveDelegationCard
						work={work}
						tediName={
							work.delegatedTediId ? tediNames[work.delegatedTediId] : null
						}
						pending={cancelRun.isPending || restartDelegation.isPending}
						onStop={() => cancelRun.mutate({ runId: work.runId })}
						onRetry={() => restartDelegation.mutate({ runId: work.runId })}
					/>
					<MachineActivity
						actions={agentRuns.machineActions.forActive(work.childRunId)}
						onRunInCloud={onRunInCloud}
					/>
					{agentRuns.forActive(work.childRunId).map((agentRun) => (
						<ChatAgentRunRow key={agentRun.workItemId} agentRun={agentRun} />
					))}
				</Fragment>
			))}
			{childRunTree.data?.tree ? (
				<li>
					<HomeChildRunsPanel
						tree={childRunTree.data.tree}
						tediNames={tediNames}
						retryingWorkItemId={
							retryDelegation.isPending
								? retryDelegation.variables?.workItemId
								: null
						}
						onRetry={(workItemId) => retryDelegation.mutate({ workItemId })}
					/>
				</li>
			) : null}
			{retryDelegation.error ? (
				<li>
					<ChatErrorLine
						message="Couldn't retry the delegation."
						category={chatErrorCategory(retryDelegation.error)}
						referenceId={chatErrorReference(retryDelegation.error)}
					/>
				</li>
			) : null}
			{restartDelegation.error ? (
				<li>
					<ChatErrorLine
						message="Couldn't restart the delegation."
						category={chatErrorCategory(restartDelegation.error)}
						referenceId={chatErrorReference(restartDelegation.error)}
					/>
				</li>
			) : null}
		</>
	);
}
