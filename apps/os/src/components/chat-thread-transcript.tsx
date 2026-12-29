import type { CarriedAnswer } from "@/lib/carried-answer";
import type { UseQueryResult } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { type RefObject, useState } from "react";
import { ChatFindBar, type ChatFindEntry } from "./chat-find";
import { useChatReadingMode } from "./chat-reading-context";
import { DesktopBrowserMini } from "./desktop-browser-mini";
import { Button } from "@/components/kumo/button";
import type { offeredWorkflowFromRuns } from "@/components/chat-cards";
import type { listProvisionalSends } from "@/lib/provisional-send";
import type { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import type { useTediNames } from "@/lib/use-tedi-names";
import { JumpToLatestControl } from "@/components/chat-jump-to-latest-control";
import { ProvisionalUserBubble } from "@/components/chat-message-parts";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";
import type {
	ChatContext,
	activeDelegations,
	finishedDelegationsByMessage,
} from "@/components/chat-transcript";
import { decodeChatContext } from "@/components/chat-transcript";
import { ChatThreadMessageRow } from "./chat-thread-message-row";
import {
	ChatThreadDelegationRows,
	ChatThreadStreamRows,
} from "./chat-thread-live-rows";
import { ChatThreadRunRows } from "./chat-thread-run-rows";
import { ChatThreadTranscriptStates } from "./chat-thread-transcript-states";
import type { useChatApprovals } from "./use-chat-approvals";
import type { useChatRunControls } from "./use-chat-run-controls";
import type { useChatStream } from "./use-chat-stream";

export function ChatThreadTranscript({
	conversationId,
	searchMessageId,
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
	onCarryAnswer,
}: {
	conversationId: string | null;
	searchMessageId?: string;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
	hasContent: boolean;
	showRunning: boolean;
	showTranscriptSkeleton: boolean;
	displayMessages: HomeMessage[];
	messages: HomeMessage[];
	provisionalSends: ReturnType<typeof listProvisionalSends>;
	olderCursor: string | null | undefined;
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
	onCarryAnswer?: (answer: CarriedAnswer) => void;
}) {
	const { activeRunIds, isActive, heldSendKeys } = stream;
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
			<DesktopBrowserMini conversationId={conversationId} />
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
				style={{ overflowAnchor: pinnedToBottom ? "none" : undefined }}
				role="log"
				aria-label="Chat"
				aria-live="polite"
				tabIndex={0}
				className="min-h-48 flex-1 overflow-y-auto bg-transparent py-4"
			>
				<div className="chat-reading-column mx-auto min-w-0 w-full max-w-3xl">
					<ChatThreadTranscriptStates
						conversationId={conversationId}
						hasContent={hasContent}
						hasMessages={messages.length > 0}
						showTranscriptSkeleton={showTranscriptSkeleton}
						transcript={transcript}
						updateDraft={updateDraft}
					/>
					{searchMessageId &&
					transcript.isSuccess &&
					olderCursor === null &&
					!displayMessages.some(({ id }) => id === searchMessageId) ? (
						<p role="status" className="type-tedix-caption text-kumo-subtle">
							The matching message is no longer available.
						</p>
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
								const latest = message.id === latestAssistantMessageId;
								return (
									<ChatThreadMessageRow
										key={message.id}
										message={message}
										runActive={
											!!message.runId && activeRunIds.includes(message.runId)
										}
										readingMode={readingMode}
										folded={
											message.id !== searchMessageId &&
											foldedReplies.has(message.id)
										}
										searchMatch={message.id === searchMessageId}
										onFold={(folded) => foldReply(message.id, folded)}
										onStartSideChat={onStartSideChat}
										onCarryAnswer={onCarryAnswer}
										latest={latest}
										onRegenerate={
											regenerateSource && latest
												? () =>
														regenerate({
															content: regenerateSource.content,
															attachments: regenerateSource.attachments,
														})
												: undefined
										}
										regenerateDisabled={isActive || send.isPending}
										showExecutionLink={executionLinks.has(message.id)}
										context={context}
										workspaceId={workspaceId}
										onFollowUp={startSend}
										finishedDelegations={finishedDelegations}
										tediNames={tediNames}
										agentRuns={agentRuns}
										onRunInCloud={latest ? runInCloud : undefined}
									/>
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
							<ChatThreadStreamRows
								stream={stream}
								displayMessages={displayMessages}
								runSet={runSet}
								agentRuns={agentRuns}
								onRunInCloud={runInCloud}
							/>
							<ChatThreadDelegationRows
								liveDelegations={liveDelegations}
								tediNames={tediNames}
								agentRuns={agentRuns}
								runControls={runControls}
								onRunInCloud={runInCloud}
							/>
							<ChatThreadRunRows
								approvals={approvals}
								runControls={runControls}
								offeredWorkflow={offeredWorkflow}
								canStartWorkflow={
									operationalContext.data?.authority?.permissions.includes(
										"tedis:update",
									) ?? false
								}
								showRunning={showRunning}
								overlayCount={stream.overlays.length}
								sendPending={send.isPending}
								startSend={startSend}
							/>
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
