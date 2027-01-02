import {
	pinnedElement,
	PinnedMessages,
	usePinJump,
} from "./workspace-chat-pins";
import { ChatBrowserHandoff } from "./chat-browser-handoff";
import { BrowserViewApp } from "@/components/browser-view-app";
import type { CarriedAnswer } from "@/lib/carried-answer";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadingArea } from "@/components/loading-area";
import { germanCopy } from "@/shared/os-copy-de";
import { ArrowDown } from "@phosphor-icons/react";
import { type ReactNode, useMemo, useState } from "react";
import { UserBubble } from "./chat-user-message";
import { chatCaption } from "@/lib/workspace-chat-caption";
import { Button } from "@/components/kumo/button";
import { Empty, EmptyTitle } from "@/components/kumo/empty";
import { PendingChatFiles } from "@/components/workspace-chat-message-files";
import { isImeComposing } from "@/lib/keyboard";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { isGoalClearCommand } from "./workspace-chat-goal";
import { useTediNames } from "@/lib/use-tedi-names";
import {
	type ChatTurn,
	type WorkspaceChatState,
} from "@/lib/workspace-chat-state";
import {
	useWorkspaceChatScroll,
	type CaughtUpChat,
} from "./use-workspace-chat-scroll";
import type { DecideApproval } from "./workspace-chat-approval";
import type { ApproveAll, RetryTurn } from "./workspace-chat-turn";
import {
	groupThreadTurns,
	renderThreadTurns,
} from "./workspace-chat-thread-turns";
import { Working } from "./workspace-chat-turn-status";
import { ChatSelectionActions } from "./chat-selection-actions";
import { useReloadHold } from "@/lib/background-reload";
import { isWorking } from "@/lib/chat-turn-follow";
import { canReadAloud } from "@/lib/read-aloud";
import { readReplyFrom } from "./workspace-chat-read-aloud";
import { ChatFindBar } from "./chat-find";
import { DesktopBrowserMini } from "./desktop-browser-mini";
import { useChatReadingMode } from "./chat-reading-context";
import {
	ownMessageMarks,
	WorkspaceChatMessageRail,
} from "./workspace-chat-message-rail";

export interface Starter {
	label: string;
	text: string | ((draft: string) => string);
	/** Does something else than fill the message box. */
	run?: () => void;
}

export const SAMPLE_BUDGET_STARTER: Starter = {
	get label() {
		return germanCopy("Try a sample budget", "Beispielbudget ausprobieren");
	},
	text: (draft) =>
		draft ||
		"Create and save an editable Sheet called “Picnic budget” with column labels Item and Cost ($) above the numbered rows. Put these fictional costs in rows 1–3 in order: sandwiches $30, drinks $12, plates $5. Put Total in A4 and =SUM(B1:B3) in B4, then link the Sheet here. Don’t use external data, share the Sheet or send messages.",
};

/** Starter prompts an empty conversation offers; a pick fills the message box. */
const STARTER_PROMPTS: readonly Starter[] = [
	{
		label: "Summarise the files in this workspace",
		text: "Summarise the files in this workspace.",
	},
	SAMPLE_BUDGET_STARTER,
	{
		label: "What changed here this week?",
		text: "What changed here this week?",
	},
];

export function Thread({
	workspaceId,
	conversationId,
	searchMessageId,
	createdId = null,
	emptyText = "Ask about this workspace. The answer streams straight from it.",
	starters = STARTER_PROMPTS,
	turns,
	firstUnread,
	chatApproval,
	onCaughtUp,
	seen,
	browserView,
	canSaveFiles,
	viewOnly,
	viewerId,
	models,
	onTrackWork,
	onResumeWork,
	onResumeRead,
	onSelectInvestigationOffer,
	pendingSend,
	sendConnectionOpen,
	catchingUp,
	remembered,
	followUps,
	renderAfterMessages,
	hasEarlier,
	onLoadEarlier,
	onDecide,
	onApproveAll,
	onPreview,
	onContinue,
	onRetry,
	questionAtComposer,
	onEdit,
	onFork,
	onOpenChat,
	onStopPart,
	onInspectMemory,
	onStarter,
	onInput,
	onQuote,
	onStartSideChat,
	onCarryAnswer,
}: {
	workspaceId: string;
	conversationId: string | null;
	searchMessageId?: string;
	/** The id a new chat was just given, before the page's address has it. */
	createdId?: string | null;
	emptyText?: string;
	starters?: readonly Starter[];
	turns: ChatTurn[];
	firstUnread?: WorkspaceUnreadAnchor;
	chatApproval?: string;
	onCaughtUp?: (chat: CaughtUpChat | null) => void;
	seen: ReadonlySet<number>;
	browserView?: WorkspaceChatState["browserView"];
	canSaveFiles: boolean;
	viewOnly?: boolean;
	/**
	 * The id the object writes this person's turns under, from its hello. The
	 * person's own messages carry no name; other people's and tedis' do.
	 */
	viewerId: string | null;
	models: ReadonlyArray<{ id: string; label: string }>;
	onTrackWork?: (offerId: string, doneWhen: string, projectId?: string) => void;
	onResumeWork?: (conversationId: string, workItemId: string) => void;
	onResumeRead?: (turn: ChatTurn) => boolean;
	onSelectInvestigationOffer?: (offerId: string) => boolean;
	pendingSend: WorkspaceChatState["pendingSend"];
	sendConnectionOpen: boolean;
	catchingUp: boolean;
	remembered: boolean;
	followUps?: ReactNode;
	renderAfterMessages?: (ready: boolean) => ReactNode;
	hasEarlier: boolean;
	onLoadEarlier: () => void;
	onDecide: DecideApproval;
	onApproveAll: ApproveAll;
	onPreview?: (approvalId: string) => void;
	/** Resumes after the last turn; `null` while another turn is busy. */
	onContinue: ((turn: ChatTurn) => void) | null;
	/** Sends a failed or stopped turn's own message again; `null` while busy. */
	onRetry: RetryTurn | null;
	/** Answers a question card; `null` while busy or for a reader. */
	questionAtComposer: boolean;
	/** "Edit from here" on a message the person sent; `null` while busy. */
	onEdit: ((turn: ChatTurn) => void) | null;
	/** "Fork from here" on a reply; `null` when nobody can write. */
	onFork: ((turn: ChatTurn) => void) | null;
	/** Opens the chat a fork came from. */
	onOpenChat?: (conversationId: string) => void;
	onStopPart?: (turnId: string) => void;
	onInspectMemory?: (command: string) => void;
	/** Puts a starter prompt in the message box; `null` when nobody can type. */
	onStarter: ((text: Starter["text"]) => void) | null;
	onInput: (text: string) => boolean;
	/** Puts a selected passage in the message box; absent when nobody can type. */
	onQuote?: (text: string, comment?: string) => void;
	onStartSideChat?: (text: string) => void;
	onCarryAnswer?: (answer: CarriedAnswer) => void;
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
	const unreadTurnId = firstUnread?.turnId;
	const threadTurns = useMemo(
		() => groupThreadTurns(turns, unreadTurnId, searchMessageId),
		[turns, unreadTurnId, searchMessageId],
	);
	const { visibleTurns, repeatedPrompts, unreadIndex, review } = threadTurns;
	const searchIndex = searchMessageId
		? visibleTurns.findIndex((turn) => turn.turnId === searchMessageId)
		: -1;
	const marks = useMemo(
		() => ownMessageMarks(visibleTurns, repeatedPrompts, viewerId),
		[visibleTurns, repeatedPrompts, viewerId],
	);
	const approvalIndex = chatApproval
		? visibleTurns.findIndex((turn) => {
				const approvals =
					turn.turnId === review?.turnId ? review.approvals : [];
				return (
					approvals.some((approval) => approval.approvalId === chatApproval) ||
					turn.approvals.some(
						(approval) =>
							!approval.staged && approval.approvalId === chatApproval,
					)
				);
			})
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
		jumpToMessage,
		jumpToUnread,
		onScroll,
	} = useWorkspaceChatScroll({
		workspaceId,
		conversationId,
		catchingUp,
		remembered,
		turnCount: turns.length,
		visibleTurnCount: visibleTurns.length,
		pendingId: pendingSend?.clientTurnId,
		firstUnread,
		unreadIndex,
		chatApproval,
		approvalIndex,
		searchMessageId,
		searchIndex,
		hasEarlier,
		sendConnectionOpen,
		seen,
		onLoadEarlier,
		onCaughtUp,
	});
	useReloadHold(pendingSend != null || turns.some(isWorking));
	const openPin = usePinJump({
		turnIds: visibleTurns.map((turn) => turn.turnId),
		hasEarlier,
		connected: sendConnectionOpen,
		seen,
		onLoadEarlier,
		onFound: (index, pin) => {
			foldReply(pin.turnId, false);
			jumpToMessage(index, pin.turnId, (row) => pinnedElement(row, pin));
		},
	});
	return (
		<div className="workspace-chat-thread-frame">
			<PinnedMessages
				key={`pins:${threadKey}`}
				viewerId={viewerId}
				tediNames={tediNames}
				onOpen={openPin}
			/>
			{conversationId ? (
				<ChatBrowserHandoff conversationId={conversationId} />
			) : null}
			<DesktopBrowserMini
				workspaceId={workspaceId}
				conversationId={conversationId}
				createdId={createdId}
			/>
			{browserView?.view &&
			turns.some((turn) => turn.turnId === browserView.turnId) ? (
				<BrowserViewApp key={browserView.turnId} view={browserView.view} />
			) : null}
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
			<div className="workspace-chat-transcript">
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
							// Space and Shift+Space scroll the chat.
							event.key !== " " &&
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
							{germanCopy("Load earlier", "Ältere Nachrichten laden")}
						</Button>
					) : null}
					{loading ? (
						<LoadingArea
							className="app-loading-late min-h-40 flex-1"
							label={germanCopy("Loading the chat", "Chat wird geladen")}
						/>
					) : null}
					{turns.length === 0 && !pendingSend && !loading ? (
						<Empty appearance="quiet" className="workspace-chat-empty">
							<EmptyTitle>{emptyText}</EmptyTitle>
							{onStarter ? (
								<div className="workspace-chat-starters flex flex-wrap justify-center gap-2">
									{starters.map((starter) => (
										<Button
											key={starter.label}
											onClick={() =>
												starter.run ? starter.run() : onStarter(starter.text)
											}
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
					{holding
						? []
						: renderThreadTurns(threadTurns, {
								firstDrawn,
								firstUnread,
								unreadDivider,
								foldedReplies,
								searchMessageId,
								foldReply,
								readingMode,
								onStartSideChat,
								onCarryAnswer,
								onTrackWork,
								onResumeWork,
								onResumeRead,
								onSelectInvestigationOffer,
								workspaceId,
								canSaveFiles,
								viewOnly,
								viewerId,
								onDecide,
								onApproveAll,
								onPreview,
								tediNames,
								models,
								onContinue,
								onRetry,
								questionAtComposer,
								onEdit,
								onFork,
								onOpenChat,
								onStopPart,
								onInspectMemory,
							})}
					{pendingSend && !isGoalClearCommand(pendingSend.text) ? (
						<div className="workspace-chat-turn" data-pending="true">
							{(!pendingSend.retryOfTurnId ||
								pendingSend.retryOfTurnId !== visibleTurns.at(-1)?.turnId) && (
								<UserBubble
									text={chatCaption({
										text: pendingSend.text,
										attachments: pendingSend.files,
									})}
									sentAt={pendingSend.sentAt}
									files={
										pendingSend.files?.length ? (
											<PendingChatFiles
												workspaceId={workspaceId}
												files={pendingSend.files}
											/>
										) : null
									}
								>
									<WorkspaceChatFocusChip focus={pendingSend.focus} />
								</UserBubble>
							)}
							<Working
								label={
									sendConnectionOpen
										? germanCopy("Sending", "Wird gesendet")
										: germanCopy(
												"No connection. Your message is kept and goes out by itself",
												"Keine Verbindung. Deine Nachricht bleibt erhalten und wird automatisch gesendet.",
											)
								}
								since={pendingSend.sentAt}
							/>
						</div>
					) : null}
					{followUps}
				</div>
				{!loading && marks.length >= 3 ? (
					<WorkspaceChatMessageRail
						key={`messages:${threadKey}`}
						marks={marks}
						scroller={scroller}
						seen={seen}
						hasEarlier={hasEarlier}
						connected={sendConnectionOpen}
						onLoadEarlier={onLoadEarlier}
						onJump={jumpToMessage}
					/>
				) : null}
			</div>
			<ChatSelectionActions
				key={`selection:${threadKey}`}
				scroller={scroller}
				onQuote={onQuote}
				onAskInSideChat={onStartSideChat}
				onReadFrom={
					canReadAloud()
						? (replyId) => {
								const turn = turns.find((turn) => turn.turnId === replyId);
								if (!turn?.reply || !turn.replyDone) return null;
								return (node, at) =>
									readReplyFrom(replyId, turn.reply, node, at);
							}
						: undefined
				}
			/>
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
			{renderAfterMessages?.(!loading)}
		</div>
	);
}
