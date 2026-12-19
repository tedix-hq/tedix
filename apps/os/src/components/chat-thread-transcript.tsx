import { isHomeRouteRetryable } from "@tedix/api-contract/utils/home-route-retry";
import type { UseQueryResult } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { Fragment, type RefObject, useState } from "react";
import {
	ChatFindBar,
	type ChatFindEntry,
	ChatReplyDisclosure,
	StartSideChatButton,
	useChatReadingMode,
} from "./chat-reading-controls";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Skeleton } from "@/components/kumo/skeleton";
import { ApprovalCard } from "@/components/chat-approval-card";
import {
	type offeredWorkflowFromRuns,
	WorkflowOfferCard,
	RunControls,
} from "@/components/chat-cards";
import { DelegationSummaryRow } from "@/components/chat-delegation-cards";
import {
	mergeToolEvents,
	sortToolStates,
	WorkTraceCard,
} from "@/components/chat-tool-call-card";
import {
	StreamedAssistantBubble,
	StreamedPhaseRow,
	StreamedRationaleRow,
} from "@/components/chat-streaming";
import { visibleOverlays } from "@/lib/overlay-state";
import type { listProvisionalSends } from "@/lib/provisional-send";
import { AgentRunCard } from "@/components/agent-run-card";
import { MachineActivity } from "@/components/machine-activity";
import { LiveDelegationCard } from "@/components/delegation-live-card";
import { HomeChildRunsPanel } from "@/components/home-child-runs-panel";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import { plainRuntimeLabel } from "@/lib/delegation-activity";
import type { useTediNames } from "@/lib/use-tedi-names";
import { JumpToLatestControl } from "@/components/chat-jump-to-latest-control";
import { ChatMessageBubble } from "@/components/chat-message-bubble";
import {
	ChatStarterPrompts,
	ProvisionalUserBubble,
	RunningIndicator,
} from "@/components/chat-message-parts";
import { ChatMessageWidgets } from "@/components/chat-message-widgets";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";
import { shouldShowRunningIndicator } from "@/components/chat-polling";
import type {
	ChatContext,
	activeDelegations,
	finishedDelegationsByMessage,
} from "@/components/chat-transcript";
import { decodeChatContext } from "@/components/chat-transcript";
import type { useChatApprovals } from "./use-chat-approvals";
import type { useChatRunControls } from "./use-chat-run-controls";
import type { useChatStream } from "./use-chat-stream";

export function ChatThreadTranscript({
	conversationId,
	workspaceId,
	context,
	hasContent,
	showRunning,
	showTranscriptSkeleton,
	displayMessages,
	messages,
	provisionalSends,
	olderCursor,
	loadingEarlier,
	loadEarlier,
	loadEarlierError,
	transcript,
	scrollRef,
	handleScroll,
	pinnedToBottom,
	jumpToLatest,
	updateDraft,
	executionLinks,
	runSet,
	stream,
	approvals,
	runControls,
	send,
	regenerate,
	startSend,
	tediNames,
	offeredWorkflow,
	operationalContext,
	agentRuns,
	finishedDelegations,
	liveDelegations,
	onStartSideChat,
}: {
	conversationId: string | null;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
	hasContent: boolean;
	showRunning: boolean;
	showTranscriptSkeleton: boolean;
	displayMessages: HomeMessage[];
	messages: HomeMessage[];
	provisionalSends: ReturnType<typeof listProvisionalSends>;
	olderCursor: string | null;
	loadingEarlier: boolean;
	loadEarlier: () => Promise<void>;
	loadEarlierError: unknown;
	transcript: Pick<
		UseQueryResult,
		"error" | "isError" | "isFetching" | "isSuccess" | "refetch"
	>;
	scrollRef: RefObject<HTMLDivElement | null>;
	handleScroll: () => void;
	pinnedToBottom: boolean;
	jumpToLatest: () => void;
	updateDraft: (value: string) => void;
	executionLinks: Set<string>;
	runSet: HomeRunSet | undefined;
	stream: ReturnType<typeof useChatStream>;
	approvals: ReturnType<typeof useChatApprovals>;
	runControls: ReturnType<typeof useChatRunControls>;
	send: { isPending: boolean };
	regenerate: (userMessage: {
		content: string;
		attachments?: HomeMessage["attachments"];
	}) => void;
	startSend: (content: string, offeredWorkflowSlug?: string) => Promise<void>;
	tediNames: ReturnType<typeof useTediNames>;
	offeredWorkflow: ReturnType<typeof offeredWorkflowFromRuns>;
	operationalContext: {
		data?: { authority?: { permissions: readonly string[] } };
	};
	agentRuns: ReturnType<typeof useChatAgentRuns>;
	finishedDelegations: ReturnType<typeof finishedDelegationsByMessage>;
	liveDelegations: ReturnType<typeof activeDelegations>;
	onStartSideChat?: (text: string) => void;
}) {
	const { activeRunIds, isActive, heldSendKeys, overlays, toolFramesRef } =
		stream;
	const readingMode = useChatReadingMode();
	const [foldedReplies, setFoldedReplies] = useState<ReadonlySet<string>>(
		new Set(),
	);
	const foldReply = (id: string, folded: boolean) => {
		setFoldedReplies((previous) => {
			if (previous.has(id) === folded) return previous;
			const next = new Set(previous);
			if (folded) next.add(id);
			else next.delete(id);
			return next;
		});
	};
	const { approvalCards, respondApproval, alwaysApprove, approvalError } =
		approvals;
	const {
		pendingRun,
		cancelRun,
		restartDelegation,
		childRunTree,
		retryDelegation,
		retryRun,
		queuedSteering,
		steeringRunId,
		steeringTargetId,
		withdrawSteering,
	} = runControls;
	const latestAssistantMessageId = displayMessages.findLast(
		(message) => message.role === "assistant",
	)?.id;
	const latestAssistantIndex = displayMessages.findLastIndex(
		(message) => message.role === "assistant",
	);
	// The "Run on a cloud computer" card sends this as the person's own message.
	const runInCloud = (task: string, machine: string) =>
		void startSend(
			`Run this on a cloud computer instead of ${machine || "the machine"}: ${task}`,
		);
	const regenerateSource =
		latestAssistantIndex > 0
			? displayMessages
					.slice(0, latestAssistantIndex)
					.findLast((message) => message.role === "user")
			: undefined;
	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			{conversationId && readingMode ? (
				<ChatFindBar
					key={conversationId}
					scroller={scrollRef}
					entries={displayMessages.flatMap<ChatFindEntry>((message) => {
						const text = decodeChatContext(message.content).content;
						if (!text) return [];
						if (message.role === "user")
							return [{ id: message.id, prompt: text }];
						if (message.role === "assistant")
							return [{ id: message.id, reply: text }];
						return [];
					})}
					onJump={(id) => foldReply(id, false)}
				/>
			) : null}
			<div
				ref={scrollRef}
				data-slot="conversation-transcript"
				onScroll={handleScroll}
				role="log"
				aria-label="Conversation"
				aria-live="polite"
				tabIndex={0}
				className="min-h-48 flex-1 overflow-y-auto bg-transparent py-4"
			>
				<div className="chat-reading-column mx-auto min-w-0 w-full max-w-3xl">
					{conversationId === null && !hasContent ? (
						<Empty appearance="inline">
							<EmptyHeader className="w-full max-w-none">
								<EmptyTitle>What can I help with?</EmptyTitle>
								<EmptyDescription>
									Ask a question, or ask for a doc, sheet or deck.
								</EmptyDescription>
								<ChatStarterPrompts onChoose={updateDraft} />
							</EmptyHeader>
						</Empty>
					) : null}
					{showTranscriptSkeleton ? (
						<div className="grid gap-2" aria-hidden>
							<Skeleton className="h-14 w-2/3" />
							<Skeleton className="ml-auto h-14 w-2/3" />
							<Skeleton className="h-14 w-2/3" />
						</div>
					) : null}
					{conversationId !== null &&
					transcript.isError &&
					messages.length === 0 ? (
						<ChatErrorLine
							message="Couldn't load this conversation."
							category={chatErrorCategory(transcript.error)}
							referenceId={chatErrorReference(transcript.error)}
							onRetry={() => {
								void transcript.refetch();
							}}
							retrying={transcript.isFetching}
						/>
					) : null}
					{conversationId !== null && transcript.isSuccess && !hasContent ? (
						<Empty appearance="inline">
							<EmptyHeader className="w-full max-w-none">
								<EmptyTitle>No messages yet</EmptyTitle>
								<EmptyDescription>
									Type a message below to get started.
								</EmptyDescription>
								<ChatStarterPrompts onChoose={updateDraft} />
							</EmptyHeader>
						</Empty>
					) : null}
					{hasContent ? (
						<ul className="m-0 grid min-w-0 grid-cols-[minmax(0,1fr)] list-none gap-4 p-0">
							{olderCursor ? (
								<li className="flex justify-center">
									<Button
										size="sm"
										variant="ghost"
										className="text-kumo-subtle"
										loading={loadingEarlier}
										disabled={loadingEarlier}
										onClick={() => void loadEarlier()}
									>
										Load earlier
									</Button>
								</li>
							) : null}
							{loadEarlierError ? (
								<li className="flex justify-center">
									<ChatErrorLine
										message="Couldn't load earlier messages."
										category={chatErrorCategory(loadEarlierError)}
										referenceId={chatErrorReference(loadEarlierError)}
										onRetry={() => void loadEarlier()}
										retrying={loadingEarlier}
									/>
								</li>
							) : null}
							{displayMessages.map((message) => {
								const runActive =
									!!message.runId && activeRunIds.includes(message.runId);
								const text = decodeChatContext(message.content).content;
								const canFold =
									readingMode &&
									message.role === "assistant" &&
									!runActive &&
									Boolean(text);
								const canStartSideChat =
									onStartSideChat &&
									text &&
									(message.role === "user" || message.role === "assistant");
								const folded = canFold && foldedReplies.has(message.id);
								return (
									<Fragment key={message.id}>
										{canFold || canStartSideChat ? (
											<li
												className={`-mb-3 flex gap-1 ${message.role === "user" ? "justify-end" : ""}`}
											>
												{canFold ? (
													<ChatReplyDisclosure
														folded={folded}
														onToggle={() => foldReply(message.id, !folded)}
													/>
												) : null}
												{canStartSideChat ? (
													<StartSideChatButton
														onClick={() => onStartSideChat(text)}
													/>
												) : null}
											</li>
										) : null}
										{folded ? null : (
											<ChatMessageBubble
												message={message}
												latest={message.id === latestAssistantMessageId}
												showExecutionLink={executionLinks.has(message.id)}
												context={context}
												workspaceId={workspaceId}
												onRegenerate={
													regenerateSource &&
													message.id === latestAssistantMessageId
														? () =>
																regenerate({
																	content: regenerateSource.content,
																	attachments: regenerateSource.attachments,
																})
														: undefined
												}
												regenerateDisabled={isActive || send.isPending}
												runActive={runActive}
											/>
										)}
										<ChatMessageWidgets
											message={message}
											onFollowUp={startSend}
										/>
										{(() => {
											const work = finishedDelegations.get(message.id);
											return work ? (
												<DelegationSummaryRow
													work={work}
													tediName={
														work.delegatedTediId
															? tediNames[work.delegatedTediId]
															: null
													}
												/>
											) : null;
										})()}
										<MachineActivity
											actions={agentRuns.machineActions.forMessage(message.id)}
											onRunInCloud={
												message.id === latestAssistantMessageId
													? runInCloud
													: undefined
											}
										/>
										{agentRuns.forMessage(message.id).map((agentRun) => (
											<AgentRunCard
												key={agentRun.workItemId}
												agentRun={agentRun}
											/>
										))}
									</Fragment>
								);
							})}
							{/* Provisional user turns render after every durable row and
					    before the assistant overlay: they are the newest thing in
					    the thread by construction, and the reconcile pass has
					    already dropped any whose durable row is in `messages`. */}
							{provisionalSends.map((send) => (
								<ProvisionalUserBubble
									key={send.idempotencyKey}
									send={send}
									held={heldSendKeys.has(send.idempotencyKey)}
								/>
							))}
							{visibleOverlays(
								overlays,
								new Set(displayMessages.map((message) => message.id)),
								new Set(
									displayMessages
										.filter((message) => message.role === "assistant")
										.flatMap((message) =>
											message.runId ? [message.runId] : [],
										),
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
							{(() => {
								const tools = sortToolStates(
									mergeToolEvents([...toolFramesRef.current.values()]).values(),
								);
								return tools.length > 0 ? (
									<WorkTraceCard tools={tools} />
								) : null;
							})()}
							<MachineActivity
								actions={agentRuns.machineActions.fromStream}
								onRunInCloud={runInCloud}
							/>
							{agentRuns.fromStream.map((agentRun) => (
								<AgentRunCard key={agentRun.workItemId} agentRun={agentRun} />
							))}
							{liveDelegations.map((work) => (
								<Fragment key={work.childRunId ?? work.runId}>
									<LiveDelegationCard
										work={work}
										tediName={
											work.delegatedTediId
												? tediNames[work.delegatedTediId]
												: null
										}
										pending={cancelRun.isPending || restartDelegation.isPending}
										onStop={() => cancelRun.mutate({ runId: work.runId })}
										onRetry={() =>
											restartDelegation.mutate({ runId: work.runId })
										}
									/>
									<MachineActivity
										actions={agentRuns.machineActions.forActive(
											work.childRunId,
										)}
										onRunInCloud={runInCloud}
									/>
									{agentRuns.forActive(work.childRunId).map((agentRun) => (
										<AgentRunCard
											key={agentRun.workItemId}
											agentRun={agentRun}
										/>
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
										onRetry={(workItemId) =>
											retryDelegation.mutate({ workItemId })
										}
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
							{approvalCards.map((card) => (
								<ApprovalCard
									key={card.approvalId}
									approval={card}
									resolving={
										respondApproval.isPending &&
										respondApproval.variables?.runId === card.runId
									}
									onResolve={(_, decision, delegateRecommendation) =>
										respondApproval.mutate({
											runId: card.runId,
											decision,
											delegateRecommendation,
										})
									}
									onAlwaysApprove={alwaysApprove}
								/>
							))}
							{approvalError ? (
								<li>
									<ChatErrorLine
										message="Couldn't record your decision. The request is still waiting; try again."
										category={chatErrorCategory(approvalError)}
										referenceId={chatErrorReference(approvalError)}
									/>
								</li>
							) : null}
							{offeredWorkflow && !showRunning ? (
								<WorkflowOfferCard
									key={offeredWorkflow.runId}
									slug={offeredWorkflow.slug}
									canStart={
										operationalContext.data?.authority?.permissions.includes(
											"tedis:update",
										) ?? false
									}
									starting={send.isPending}
									onStart={() =>
										void startSend(
											`Start the ${offeredWorkflow.slug} workflow`,
											offeredWorkflow.slug,
										)
									}
								/>
							) : null}
							{shouldShowRunningIndicator({
								showRunning,
								overlayCount: overlays.length,
							}) ? (
								<RunningIndicator
									label={
										plainRuntimeLabel(pendingRun?.progress?.label) ??
										plainRuntimeLabel(pendingRun?.progress?.detail)
									}
								/>
							) : null}
							{/* Retry sits under the line it acts on; Stop is the
						    composer's send slot. */}
							{pendingRun?.status === "failed" ? (
								<li className="flex w-full justify-start">
									<RunControls
										status={pendingRun.status}
										delegated={pendingRun.delegatedTediId != null}
										routeRetryable={isHomeRouteRetryable(pendingRun)}
										pending={cancelRun.isPending || retryRun.isPending}
										onRetry={() => retryRun.mutate({ runId: pendingRun.id })}
									/>
								</li>
							) : null}
							{queuedSteering.map((message) => (
								<li
									key={`steering:${message.id}`}
									className="ml-auto max-w-full whitespace-pre-wrap break-words rounded-lg bg-kumo-tint p-3 type-tedix-body"
									data-steering-status="queued"
								>
									{message.content}
									<div className="mt-1 text-kumo-subtle type-tedix-caption">
										Queued · waiting for the run
									</div>
								</li>
							))}
							{queuedSteering.length > 0 &&
							!steeringRunId &&
							steeringTargetId ? (
								<li>
									<Button
										variant="secondary"
										size="sm"
										loading={withdrawSteering.isPending}
										onClick={() =>
											withdrawSteering.mutate({ runId: steeringTargetId })
										}
									>
										Return queued messages to draft
									</Button>
								</li>
							) : null}
							{retryRun.error ? (
								<li>
									<ChatErrorLine
										message="Couldn't start the retry."
										category={chatErrorCategory(retryRun.error)}
										referenceId={chatErrorReference(retryRun.error)}
									/>
								</li>
							) : null}
						</ul>
					) : null}
				</div>
			</div>
			<JumpToLatestControl
				visible={!pinnedToBottom && hasContent}
				onJump={jumpToLatest}
			/>
		</div>
	);
}
