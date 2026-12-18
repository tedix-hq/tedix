import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadingArea } from "@/components/loading-area";
import { ArrowDown } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { observeScrollResize } from "@tedix/chat-transport/composer-semantics";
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
import type { Starter, CaughtUpChat } from "./workspace-chat";
import type { DecideApproval } from "./workspace-chat-approval";
import {
	type ApproveAll,
	type RetryTurn,
	TurnView,
	Working,
	type StagedReview,
} from "./workspace-chat-turn";
import { launchedRuns } from "./workspace-chat-linked-work";
import { ChatFindBar, useChatReadingMode } from "./chat-reading-controls";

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

type ThreadPosition = {
	top: number;
	turnId?: string;
	offset?: number;
};

// Missing entries follow the end, including when a new conversation opens.
const threadPositions = new Map<string, ThreadPosition>();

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
	const scroller = useRef<HTMLDivElement | null>(null);
	const stick = useRef(true);
	const [atLatest, setAtLatest] = useState(true);
	const threadKey = JSON.stringify([workspaceId, conversationId]);
	const positioned = useRef<HTMLDivElement | null>(null);
	const lastPendingId = useRef<string | undefined>(undefined);
	// The thread this pane has drawn. Until a thread's saved messages have all
	// arrived, it shows one loading state; then it draws them in one go, already
	// at the latest message, instead of growing and scrolling batch by batch.
	// A reconnect later keeps the drawn thread on screen.
	const [shownKey, setShownKey] = useState<string | null>(null);
	const holding = catchingUp && shownKey !== threadKey;
	const loading = holding || (catchingUp && turns.length === 0);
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
	// A long chat draws only its newest turns first; older ones are added as
	// the person scrolls up, so opening it does not lay out every turn at once.
	const [drawn, setDrawn] = useState({
		key: threadKey,
		count: INITIAL_DRAWN_TURNS,
	});
	const drawnCount =
		drawn.key === threadKey ? drawn.count : INITIAL_DRAWN_TURNS;
	const firstDrawn = Math.max(0, visibleTurns.length - drawnCount);
	const unreadDivider = useRef<HTMLDivElement>(null);
	const [jump, setJump] = useState<{ target: WorkspaceUnreadAnchor }>();
	const requestedBefore = useRef<number | null>(null);
	const keepPlace = useRef<{ turnId: string; offset: number } | null>(null);
	const drawEarlier = (node: HTMLDivElement) => {
		if (firstDrawn === 0 || keepPlace.current) return;
		const top = node.getBoundingClientRect().top;
		const row = Array.from(node.querySelectorAll("[data-chat-turn-id]")).find(
			(element) => element.getBoundingClientRect().bottom > top,
		);
		const turnId = row?.getAttribute("data-chat-turn-id");
		if (row && turnId)
			keepPlace.current = {
				turnId,
				offset: row.getBoundingClientRect().top - top,
			};
		setDrawn({ key: threadKey, count: drawnCount + DRAWN_TURNS_PAGE });
	};
	// Older turns were added above: put the turn the person was reading back
	// where it was, before paint.
	useLayoutEffect(() => {
		const place = keepPlace.current;
		const node = scroller.current;
		if (!place || !node) return;
		keepPlace.current = null;
		const row = Array.from(node.querySelectorAll("[data-chat-turn-id]")).find(
			(element) => element.getAttribute("data-chat-turn-id") === place.turnId,
		);
		if (row)
			node.scrollTop +=
				row.getBoundingClientRect().top -
				node.getBoundingClientRect().top -
				place.offset;
	}, [firstDrawn]);
	// Before paint, so a thread never shows its top and then jumps down. It
	// follows new output only while the person is already at the bottom.
	useLayoutEffect(() => {
		const node = scroller.current;
		if (!node) return;
		const opening = positioned.current !== node;
		// During replay the saved row may not have arrived yet.
		if (opening && catchingUp) return;
		const pendingId = pendingSend?.clientTurnId;
		const sent = pendingId !== undefined && lastPendingId.current !== pendingId;
		lastPendingId.current = pendingId;
		if (opening) {
			positioned.current = node;
			const position = threadPositions.get(threadKey);
			stick.current = position === undefined;
			if (position) {
				const row = Array.from(
					node.querySelectorAll("[data-chat-turn-id]"),
				).find(
					(element) =>
						element.getAttribute("data-chat-turn-id") === position.turnId,
				);
				node.scrollTop =
					row && position.offset !== undefined
						? node.scrollTop +
							row.getBoundingClientRect().top -
							node.getBoundingClientRect().top +
							position.offset
						: position.top;
			}
			setAtLatest(stick.current);
		} else if (sent) {
			stick.current = true;
			threadPositions.delete(threadKey);
			setAtLatest(true);
		}
		if (stick.current) node.scrollTop = node.scrollHeight;
		if (!catchingUp && shownKey !== threadKey) setShownKey(threadKey);
	});
	useLayoutEffect(() => {
		if (!jump || jump.target !== firstUnread || loading) return;
		if (unreadIndex < 0) {
			if (!hasEarlier || !sendConnectionOpen) return;
			// Ask for one page per cursor, even when it contains no new turns.
			let before = Infinity;
			for (const seq of seen) before = Math.min(before, seq);
			if (before !== Infinity && before !== requestedBefore.current) {
				requestedBefore.current = before;
				onLoadEarlier();
			}
			return;
		}
		if (unreadIndex < firstDrawn) {
			setDrawn({ key: threadKey, count: visibleTurns.length - unreadIndex });
			return;
		}
		const node = scroller.current;
		const divider = unreadDivider.current;
		if (!node || !divider) return;
		node.scrollTop +=
			divider.getBoundingClientRect().top - node.getBoundingClientRect().top;
		stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
		setAtLatest(stick.current);
		divider.focus({ preventScroll: true });
		setJump(undefined);
	});
	// Pictures loading and markdown reflowing change the height after render;
	// keep a thread that was at the bottom there.
	useEffect(() => {
		const node = scroller.current;
		if (!node) return;
		const stopResize = observeScrollResize(node, () => stick.current);
		let observer: ResizeObserver | undefined;
		let mutations: MutationObserver | undefined;
		if (typeof ResizeObserver !== "undefined") {
			const watched = new Set<Element>();
			observer = new ResizeObserver(() => {
				if (stick.current) node.scrollTop = node.scrollHeight;
			});
			const watch = () => {
				for (const child of Array.from(node.children)) {
					if (watched.has(child)) continue;
					watched.add(child);
					observer?.observe(child);
				}
			};
			watch();
			mutations = new MutationObserver(watch);
			mutations.observe(node, { childList: true });
		}
		return () => {
			stopResize();
			observer?.disconnect();
			mutations?.disconnect();
		};
	}, [threadKey]);
	// Only a drawn, live thread scrolled to its latest message counts as read.
	const caughtUp =
		conversationId !== null &&
		sendConnectionOpen &&
		!catchingUp &&
		shownKey === threadKey &&
		atLatest &&
		!jump;
	const reportCaughtUp = useRef(onCaughtUp);
	reportCaughtUp.current = onCaughtUp;
	useEffect(() => {
		if (!caughtUp || conversationId === null) return;
		reportCaughtUp.current?.({ workspaceId, conversationId });
		return () => reportCaughtUp.current?.(null);
	}, [caughtUp, conversationId, workspaceId]);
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
										!turn.handedFrom
											? turn.text
											: undefined,
									reply: turn.reply,
								}))
					}
					onJump={(id) => {
						const index = visibleTurns.findIndex((turn) => turn.turnId === id);
						if (index < 0) return;
						stick.current = false;
						setAtLatest(false);
						foldReply(id, false);
						if (index < firstDrawn)
							setDrawn({ key: threadKey, count: visibleTurns.length - index });
					}}
				/>
			) : null}
			{firstUnread && (unreadIndex >= 0 || hasEarlier) && !loading ? (
				<Button
					className="workspace-chat-jump-unread"
					disabled={unreadIndex < 0 && !sendConnectionOpen}
					onClick={() => {
						requestedBefore.current = null;
						setJump({ target: firstUnread });
					}}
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
				onScroll={(event) => {
					const node = event.currentTarget;
					if (positioned.current !== node) return;
					stick.current =
						node.scrollHeight - node.scrollTop - node.clientHeight < 48;
					setAtLatest(stick.current);
					if (node.scrollTop < 400) drawEarlier(node);
					if (stick.current) {
						threadPositions.delete(threadKey);
					} else {
						const top = node.getBoundingClientRect().top;
						const row = Array.from(
							node.querySelectorAll("[data-chat-turn-id]"),
						).find((element) => element.getBoundingClientRect().bottom > top);
						threadPositions.set(threadKey, {
							top: node.scrollTop,
							turnId: row?.getAttribute("data-chat-turn-id") ?? undefined,
							offset: row ? top - row.getBoundingClientRect().top : undefined,
						});
					}
				}}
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

/** Turns a chat draws when it opens, and each time the person scrolls up. */
const INITIAL_DRAWN_TURNS = 30;

const DRAWN_TURNS_PAGE = 30;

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
