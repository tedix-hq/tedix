import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadingArea } from "@/components/loading-area";
import { ArrowDown } from "@phosphor-icons/react";
import { useState } from "react";
import { UserBubble } from "./workspace-chat-user-message";
import { chatCaption } from "@/lib/workspace-chat-caption";
import { Button } from "@/components/kumo/button";
import { Empty, EmptyTitle } from "@/components/kumo/empty";
import { PendingChatFiles } from "@/components/workspace-chat-message-files";
import { isImeComposing } from "@/lib/keyboard";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { useTediNames } from "@/lib/use-tedi-names";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import {
	type ChatTurn,
	type WorkspaceChatState,
} from "@/lib/workspace-chat-state";
import { QueuedMessages } from "./workspace-chat-queued";
import {
	useWorkspaceChatScroll,
	type CaughtUpChat,
} from "./use-workspace-chat-scroll";
import type { DecideApproval } from "./workspace-chat-approval";
import {
	type ApproveAll,
	type RetryTurn,
	TurnView,
	type StagedReview,
} from "./workspace-chat-turn";
import { Working } from "./workspace-chat-turn-status";
import { launchedRuns } from "./workspace-chat-linked-work";
import { ChatFindBar } from "./chat-find";
import { useChatReadingMode } from "./chat-reading-context";

export interface Starter {
	label: string;
	text: string;
}

/** Starter prompts an empty conversation offers; a pick fills the message box. */
const STARTER_PROMPTS: readonly Starter[] = [
	{
		label: "Summarise the files in this workspace",
		text: "Summarise the files in this workspace.",
	},
	{ label: "Make a sheet to track…", text: "Make a sheet to track " },
	{
		label: "What changed here this week?",
		text: "What changed here this week?",
	},
];

export function Thread({
	workspaceId,
	conversationId,
	emptyText = "Ask about this workspace. The answer streams straight from it.",
	starters = STARTER_PROMPTS,
	turns,
	firstUnread,
	onCaughtUp,
	seen,
	browserView,
	canSaveFiles,
	viewerId,
	models,
	queued,
	onTrackWork,
	onChangeQueuedMessage,
	pendingSend,
	sendConnectionOpen,
	catchingUp,
	hasEarlier,
	onLoadEarlier,
	onDecide,
	onApproveAll,
	onPreview,
	onContinue,
	onRetry,
	onEdit,
	onStarter,
	onInput,
	onStartSideChat,
	onUseReply,
}: {
	workspaceId: string;
	conversationId: string | null;
	emptyText?: string;
	starters?: readonly Starter[];
	turns: ChatTurn[];
	firstUnread?: WorkspaceUnreadAnchor;
	onCaughtUp?: (chat: CaughtUpChat | null) => void;
	seen: ReadonlySet<number>;
	browserView?: WorkspaceChatState["browserView"];
	canSaveFiles: boolean;
	/**
	 * The id the object writes this person's turns under, from its hello. The
	 * person's own messages carry no name; other people's and tedis' do.
	 */
	viewerId: string | null;
	models: ReadonlyArray<{ id: string; label: string }>;
	/** Sent while the agent works; it has not read them yet. */
	queued: WorkspaceChatState["queued"];
	onChangeQueuedMessage?: WorkspaceChatClient["changeQueuedMessage"];
	onTrackWork?: (offerId: string, doneWhen: string, projectId?: string) => void;
	pendingSend: WorkspaceChatState["pendingSend"];
	sendConnectionOpen: boolean;
	catchingUp: boolean;
	hasEarlier: boolean;
	onLoadEarlier: () => void;
	onDecide: DecideApproval;
	onApproveAll: ApproveAll;
	onPreview?: (approvalId: string) => void;
	/** Resumes after the last turn; `null` while another turn is busy. */
	onContinue: ((turn: ChatTurn) => void) | null;
	/** Sends a failed or stopped turn's own message again; `null` while busy. */
	onRetry: RetryTurn | null;
	/** Puts the newest turn's message back in the composer; `null` while busy. */
	onEdit: RetryTurn | null;
	/** Puts a starter prompt in the message box; `null` when nobody can type. */
	onStarter: ((text: string) => void) | null;
	onInput: (text: string) => boolean;
	onStartSideChat?: (text: string) => void;
	onUseReply?: (text: string) => void;
}) {
	const tediNames = useTediNames();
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
	const launches = new Set(
		turns.flatMap((turn) => [
			...launchedRuns(turn).keys(),
			...Object.keys(turn.workCards ?? {}),
		]),
	);
	const reports = new Map<string, ChatTurn[]>();
	const review = stagedReview(turns);
	const visibleTurns = turns.filter((turn) => {
		const id = turn.runReport?.workItemId;
		if (!id || !launches.has(id) || !turn.reply || turn.status !== "done")
			return true;
		reports.set(id, [...(reports.get(id) ?? []), turn]);
		return false;
	});
	const repeatedPrompts = visibleTurns.map((turn, index) => {
		const previous = visibleTurns[index - 1];
		return (
			previous !== undefined &&
			turn.retryOfTurnId === previous.turnId &&
			previous.authorId === turn.authorId &&
			previous.authorKind === turn.authorKind &&
			previous.text === turn.text &&
			(previous.attachments ?? []).length === (turn.attachments ?? []).length &&
			(previous.attachments ?? []).every(
				(file, i) =>
					file.revisionId === turn.attachments?.[i]?.revisionId &&
					file.chatOnly === turn.attachments?.[i]?.chatOnly &&
					file.outputId === turn.attachments?.[i]?.outputId,
			)
		);
	});
	const latestTurn = visibleTurns.at(-1);
	const latestPromptIndex = repeatedPrompts.lastIndexOf(false);
	const unreadTurnId = firstUnread?.turnId;
	const unreadWorkId = unreadTurnId
		? turns.find((turn) => turn.turnId === unreadTurnId)?.runReport?.workItemId
		: undefined;
	const foldedUnreadWorkId =
		unreadWorkId &&
		reports.get(unreadWorkId)?.some((turn) => turn.turnId === unreadTurnId)
			? unreadWorkId
			: undefined;
	const unreadIndex = unreadTurnId
		? visibleTurns.findIndex((turn) =>
				foldedUnreadWorkId
					? Object.hasOwn(turn.workCards ?? {}, foldedUnreadWorkId) ||
						launchedRuns(turn).has(foldedUnreadWorkId)
					: turn.turnId === unreadTurnId,
			)
		: -1;
	const {
		threadKey,
		scroller,
		holding,
		loading,
		atLatest,
		firstDrawn,
		unreadDivider,
		revealTurn,
		jumpToUnread,
		onScroll,
	} = useWorkspaceChatScroll({
		workspaceId,
		conversationId,
		catchingUp,
		turnCount: turns.length,
		visibleTurnCount: visibleTurns.length,
		pendingId: pendingSend?.clientTurnId,
		firstUnread,
		unreadIndex,
		hasEarlier,
		sendConnectionOpen,
		seen,
		onLoadEarlier,
		onCaughtUp,
	});
	return (
		<div className="workspace-chat-thread-frame">
			{conversationId && readingMode ? (
				<ChatFindBar
					key={`find:${threadKey}`}
					scroller={scroller}
					entries={
						holding
							? []
							: visibleTurns.map((turn, index) => ({
									id: turn.turnId,
									prompt:
										!repeatedPrompts[index] &&
										!turn.runReport &&
										!turn.commandReport &&
										!turn.handedFrom
											? turn.text
											: undefined,
									reply: turn.reply,
								}))
					}
					onJump={(id) => {
						const index = visibleTurns.findIndex((turn) => turn.turnId === id);
						if (index < 0) return;
						foldReply(id, false);
						revealTurn(index);
					}}
				/>
			) : null}
			{firstUnread && (unreadIndex >= 0 || hasEarlier) && !loading ? (
				<Button
					className="workspace-chat-jump-unread"
					disabled={unreadIndex < 0 && !sendConnectionOpen}
					onClick={() => jumpToUnread(firstUnread)}
					size="sm"
					variant="secondary"
				>
					Jump to first unread
				</Button>
			) : null}
			<div
				className="workspace-chat-thread"
				// Chromium can fire an anchor scroll before the resize observer runs.
				style={{ overflowAnchor: atLatest ? "none" : undefined }}
				key={threadKey}
				tabIndex={-1}
				onKeyDown={(event) => {
					if (
						event.target === event.currentTarget &&
						!event.defaultPrevented &&
						!isImeComposing(event) &&
						!event.ctrlKey &&
						!event.altKey &&
						!event.metaKey &&
						event.key.length === 1 &&
						onInput(event.key)
					)
						event.preventDefault();
				}}
				onPaste={(event) => {
					if (
						event.target !== event.currentTarget ||
						event.defaultPrevented ||
						event.clipboardData.files.length
					)
						return;
					const text = event.clipboardData.getData("text/plain");
					if (text && onInput(text)) event.preventDefault();
				}}
				onScroll={(event) => onScroll(event.currentTarget)}
				ref={scroller}
			>
				{hasEarlier && firstDrawn === 0 && !holding ? (
					<Button onClick={onLoadEarlier} size="xs" variant="ghost">
						Load earlier
					</Button>
				) : null}
				{loading ? (
					<LoadingArea
						className="app-loading-late min-h-40 flex-1"
						label="Loading the conversation"
					/>
				) : null}
				{turns.length === 0 && !pendingSend && !loading ? (
					<Empty appearance="quiet" className="workspace-chat-empty">
						<EmptyTitle className="font-semibold">{emptyText}</EmptyTitle>
						{onStarter ? (
							<div className="flex flex-wrap justify-center gap-2">
								{starters.map((starter) => (
									<Button
										key={starter.label}
										onClick={() => onStarter(starter.text)}
										size="sm"
										type="button"
										variant="outline"
									>
										{starter.label}
									</Button>
								))}
							</div>
						) : null}
					</Empty>
				) : null}
				{(holding ? [] : visibleTurns.slice(firstDrawn)).map(
					(turn, drawnIndex) => {
						const index = firstDrawn + drawnIndex;
						const last = index === visibleTurns.length - 1;
						const stopped =
							turn.status === "cancelled" || turn.status === "error";
						const divider = index === unreadIndex && (
							<div
								className="workspace-chat-unread-divider"
								ref={unreadDivider}
								tabIndex={-1}
							>
								New messages
							</div>
						);
						return (
							<TurnView
								onStartSideChat={onStartSideChat}
								onUseReply={onUseReply}
								foldedReply={foldedReplies.has(turn.turnId)}
								onToggleReply={
									readingMode
										? () =>
												foldReply(turn.turnId, !foldedReplies.has(turn.turnId))
										: undefined
								}
								reports={reports}
								unreadDivider={divider}
								unreadPart={foldedUnreadWorkId ? "report" : firstUnread?.part}
								unreadReportTurnId={unreadTurnId}
								onTrackWork={onTrackWork}
								showPrompt={!repeatedPrompts[index]}
								key={turn.turnId}
								workspaceId={workspaceId}
								canSaveFiles={canSaveFiles}
								viewerId={viewerId}
								modelLabel={
									models.find((model) => model.id === turn.model)?.label ??
									turn.model
								}
								onDecide={onDecide}
								onApproveAll={onApproveAll}
								onPreview={onPreview}
								review={review?.turnId === turn.turnId ? review : null}
								appDraftsInReview={
									review !== null && review.appDrafts.length > 0
								}
								onContinue={
									last && stopped && onContinue ? () => onContinue(turn) : null
								}
								onRetry={last || turn.status === "error" ? onRetry : null}
								onEdit={
									onEdit && latestTurn && index === latestPromptIndex
										? () => onEdit(latestTurn)
										: null
								}
								turn={turn}
								browserView={
									browserView?.turnId === turn.turnId ? browserView.view : null
								}
								tediNames={tediNames}
							/>
						);
					},
				)}
				<QueuedMessages
					messages={queued}
					onChangeMessage={onChangeQueuedMessage}
					connected={sendConnectionOpen}
					workspaceId={workspaceId}
					canSaveFiles={canSaveFiles}
					tediNames={tediNames}
					viewerId={viewerId}
				/>
				{pendingSend ? (
					<div className="workspace-chat-turn" data-pending="true">
						{(!pendingSend.retryOfTurnId ||
							pendingSend.retryOfTurnId !== visibleTurns.at(-1)?.turnId) && (
							<UserBubble
								text={chatCaption({
									text: pendingSend.text,
									attachments: pendingSend.files,
								})}
								sentAt={pendingSend.sentAt}
							>
								<WorkspaceChatFocusChip focus={pendingSend.focus} />
								<PendingChatFiles
									workspaceId={workspaceId}
									files={pendingSend.files}
								/>
							</UserBubble>
						)}
						<Working
							label={sendConnectionOpen ? "Sending" : "Waiting to confirm send"}
							since={pendingSend.sentAt}
						/>
					</div>
				) : null}
			</div>
			{atLatest ? null : (
				<Button
					className="workspace-chat-jump"
					icon={<ArrowDown aria-hidden />}
					onClick={(event) => {
						const node = scroller.current;
						if (node)
							node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
						// Enter or Space (no pointer) puts the cursor back in the composer.
						if (event.detail === 0)
							document
								.querySelector<HTMLTextAreaElement>(
									"[data-workspace-chat-input]",
								)
								?.focus({ preventScroll: true });
					}}
					size="sm"
					variant="secondary"
				>
					Jump to latest
				</Button>
			)}
		</div>
	);
}

function stagedReview(turns: readonly ChatTurn[]): StagedReview | null {
	const approvals = turns.flatMap((turn) =>
		turn.approvals.filter((approval) => approval.staged),
	);
	if (!approvals.length) return null;
	const last = turns.findLast((turn) =>
		turn.approvals.some((approval) => approval.staged),
	);
	return last
		? {
				turnId: last.turnId,
				approvals,
				appDrafts: turns.flatMap((turn) => turn.appDrafts ?? []),
			}
		: null;
}
