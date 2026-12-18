import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "@/lib/conversation-markdown";
import { ChatMoveDialog } from "./chat-move-dialog";
import {
	ChatActionsMenu,
	ChatDetails,
	ChatDetailsButton,
	ChatFindButton,
	ChatSidebarToggle,
	type StartSideChat,
} from "./chat-reading-controls";
import { WorkspaceChatDetails } from "./workspace-chat-details";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadingArea } from "@/components/loading-area";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import "./workspace-chat.css";
import {
	ArrowLeft,
	DotsThree,
	Trash,
	WarningCircle,
} from "@phosphor-icons/react";
import {
	type ReactNode,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { UnreadBadge } from "@/components/unread-badge";
import { ApprovalTray } from "@/components/workspace-chat-approval-tray";
import { WorkspaceChatDropZone } from "@/components/workspace-chat-attach";
import { WorkspaceChatBrief } from "./workspace-chat-brief";
import { toast } from "@/components/kumo/toast";
import { useTediNames } from "@/lib/use-tedi-names";
import type { createWorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import {
	ConversationList,
	type ConversationNotifications,
	ConversationTitle,
} from "@/components/workspace-chat-conversations";
import { VIEW_ONLY_CHAT_REASON } from "@/lib/workspace-view-only";
import { WORKSPACE_AGENT } from "./composer-toolbar";
import { Composer } from "./workspace-chat-composer";
import { ConnectionChip, WorkspaceModelPicker } from "./workspace-chat-meta";
import { Thread, type Starter } from "./workspace-chat-thread";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { useWorkspaceConversation } from "./use-workspace-conversation";
import { useWorkspaceConversationModel } from "./use-workspace-conversation-model";
import { useWorkspaceChatSend } from "./use-workspace-chat-send";

const StagedPreview = lazy(async () => ({
	default: (await import("@/components/workspace-chat-staged-preview"))
		.WorkspaceChatStagedPreview,
}));

export type WorkspaceChatProps = {
	workspaceId: string;
	/** `null` = a fresh conversation; the first turn creates it in the object. */
	conversationId: string | null;
	/** The conversation list replaces the thread. */
	listOpen: boolean;
	onOpenList: () => void;
	hideHeader?: boolean;
	onStartSideChat?: StartSideChat;
	onUseReply?: (text: string) => void;
	onSelectConversation: (conversationId: string | null) => void;
	/** The Brief action can carry the source recipient into the new draft. */
	onFreshChat?: () => void;
	/** The object assigned an id to this pane's first turn. */
	onConversationCreated?: (conversationId: string) => void;
	/** Lets an adjacent control enqueue a message through this chat. */
	onSendMessageReady?: (send: (content: string) => void) => void;
	onBrowseResources?: () => void;
	stagedPreviewTarget?: HTMLElement | null;
	onStagedPreviewChange?: (close: (() => void) | null) => void;
	autoFocusComposer?: boolean;
	/** Unread chat rows per conversation id, for the badges in the list. */
	unreadByConversation?: ReadonlyMap<string, number>;
	firstUnread?: WorkspaceUnreadAnchor;
	/**
	 * The open conversation has finished loading over an open connection and
	 * its latest message is in view; `null` while it replays, reconnects, is
	 * scrolled up, or closes.
	 */
	onCaughtUp?: (chat: CaughtUpChat | null) => void;
	/** Which conversations notify the person, and how to change one. */
	chatNotifications?: ConversationNotifications;
	/** Something happened in the open conversation: a turn started, finished or asked for a decision. */
	onActivity?: () => void;
	/** The person can view this workspace but not chat in it. */
	viewOnly?: boolean;
	/** Every conversation the chat knows, for a host that shows them itself. */
	onConversations?: (conversations: readonly ConversationSummary[]) => void;
	/**
	 * Opens the host's Agents view. The list then links to it and keeps only
	 * the conversations people started; the runs agents started are listed there.
	 */
	onOpenAgents?: () => void;
	/**
	 * The tedi that answers every message of this chat. The composer then
	 * offers no choice of its own, and a new chat starts on the tedi default
	 * model.
	 */
	tediId?: string | null;
	/** The host's picker is set explicitly to the workspace agent. */
	useWorkspaceAgent?: boolean;
	loadingRecipient?: boolean;
	/**
	 * `personChat`: this is the person's own private workspace, so a new chat
	 * starts on the administrator's default for a person's chat, as a chat
	 * with a tedi does, and the workspace applies it until the person picks.
	 */
	modelDefault?: "personChat";
	/** Shown in the composer row, where the choice of who replies sits. */
	composerSlot?: (canChooseWorkspace: boolean) => ReactNode;
	/** Keeps the /chat draft text together when its workspace changes. */
	newDraftScope?: string;
	isolateNewDraftFiles?: boolean;
	/**
	 * The host lists the conversations beside the thread on wide screens, so
	 * the header's back button shows on narrow ones only.
	 */
	embedded?: boolean;
	/** The message box's hint; "Ask this workspace…" when absent. */
	placeholder?: string;
	/** The line an empty thread shows. */
	emptyText?: string;
	/** What an empty thread offers to ask; workspace starters when absent. */
	starters?: readonly Starter[];
	/** What the message box is called for screen readers. */
	composerLabel?: string;
	/** Test seam. */
	createClient?: typeof createWorkspaceChatClient;
};

export function WorkspaceChat({
	workspaceId,
	conversationId,
	listOpen,
	onOpenList,
	hideHeader = false,
	onStartSideChat,
	onUseReply,
	onSelectConversation,
	onFreshChat,
	onConversationCreated,
	onSendMessageReady,
	onBrowseResources,
	stagedPreviewTarget,
	onStagedPreviewChange,
	autoFocusComposer = false,
	unreadByConversation,
	firstUnread,
	onCaughtUp,
	chatNotifications,
	onActivity,
	viewOnly = false,
	onConversations,
	onOpenAgents,
	tediId = null,
	useWorkspaceAgent = false,
	loadingRecipient = false,
	modelDefault,
	composerSlot,
	newDraftScope,
	isolateNewDraftFiles,
	embedded = false,
	placeholder,
	emptyText,
	starters,
	composerLabel,
	createClient,
}: WorkspaceChatProps) {
	const {
		state,
		client,
		connection,
		catchingUp,
		notePost,
		running,
		waiting,
		connected,
		currentConversation,
		title,
		changeConversation,
		loadingConversations,
	} = useWorkspaceConversation({
		workspaceId,
		conversationId,
		createClient,
		viewOnly,
		onConversations,
		onConversationCreated,
		onSelectConversation,
		onOpenList,
		onActivity,
	});
	const [previewSelection, setPreviewSelection] = useState<{
		workspaceId: string;
		conversationId: string | null;
		approvalId: string;
	} | null>(null);
	const previewTrigger = useRef<HTMLElement | null>(null);
	const closePreview = useCallback(() => {
		setPreviewSelection(null);
		const trigger = previewTrigger.current;
		previewTrigger.current = null;
		if (trigger)
			requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
	}, []);
	const previewApproval =
		!viewOnly &&
		!listOpen &&
		previewSelection?.workspaceId === workspaceId &&
		previewSelection.conversationId === state.conversationId
			? state.turns
					.flatMap((turn) => turn.approvals)
					.find(
						(approval) =>
							approval.approvalId === previewSelection.approvalId &&
							approval.decision === null,
					)
			: undefined;
	const previewOpen = Boolean(previewApproval && client);
	useLayoutEffect(() => {
		if (!previewOpen || !stagedPreviewTarget) return;
		onStagedPreviewChange?.(closePreview);
		return () => onStagedPreviewChange?.(null);
	}, [closePreview, onStagedPreviewChange, previewOpen, stagedPreviewTarget]);
	useEffect(() => {
		if (!previewOpen) closePreview();
	}, [closePreview, previewOpen]);
	const stagedPreview =
		previewApproval && client ? (
			<Suspense
				fallback={<LoadingArea label="Loading staged output preview" />}
			>
				<StagedPreview
					key={previewApproval.approvalId}
					approval={previewApproval}
					client={client}
					ready={connection.phase === "open" && !catchingUp}
					onClose={closePreview}
				/>
			</Suspense>
		) : null;
	// Starter prompts replace the draft. Typing in the timeline appends to it.
	const fillComposer = useRef<
		((text: string, append?: boolean) => boolean) | null
	>(null);
	// The turn whose message is being edited; the next send retries it.
	const editingTurnId = useRef<string | null>(null);
	const tediNames = useTediNames();
	const pinnedTediId = useWorkspaceAgent ? WORKSPACE_AGENT : tediId;

	// Tedi chats and private workspaces use the administrator's personal-chat default.
	const { shownModelId, sentModelId, selectModel } =
		useWorkspaceConversationModel({
			conversationId,
			personChat: Boolean(tediId) || modelDefault === "personChat",
			models: state.models,
			turns: state.turns,
		});
	const { chatOff, send, sendNewConversation, continueTurn } =
		useWorkspaceChatSend({
			workspaceId,
			conversationId,
			turns: state.turns,
			client,
			notePost,
			viewOnly,
			loadingRecipient,
			pinnedTediId,
			sentModelId,
			embedded,
			onSelectConversation,
			onSendMessageReady,
		});
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const modelControl = state.models.length ? (
		<WorkspaceModelPicker
			offered={state.models}
			selectedId={shownModelId}
			onSelect={selectModel}
			disabled={connection.phase !== "open"}
		/>
	) : null;
	const unreadElsewhere = [...(unreadByConversation ?? [])].reduce(
		(sum, [id, count]) => (id === conversationId ? sum : sum + count),
		0,
	);

	const viewOnlyNote = viewOnly ? (
		<p
			className="workspace-chat-view-only"
			data-testid="workspace-chat-view-only"
			role="status"
		>
			{VIEW_ONLY_CHAT_REASON}
		</p>
	) : null;
	const [movingChat, setMovingChat] = useState(false);
	if (listOpen) {
		return (
			<WorkspaceChatDropZone
				className="workspace-chat"
				data-testid="workspace-chat"
			>
				<ConversationList
					conversations={state.conversations}
					loading={loadingConversations}
					onOpenAgents={onOpenAgents}
					activeId={conversationId}
					activeRunning={running !== null}
					activePendingApprovals={waiting.length}
					onChange={changeConversation}
					onSelect={onSelectConversation}
					unread={unreadByConversation}
					notifications={chatNotifications}
				/>
				{viewOnlyNote}
				<Composer
					key="composer"
					client={client}
					draftConversationId={conversationId ?? state.conversationId}
					state={state}
					modelControl={modelControl}
					workspaceId={workspaceId}
					onBrowseResources={onBrowseResources}
					pinnedTediId={pinnedTediId ?? (embedded ? WORKSPACE_AGENT : null)}
					slot={composerSlot}
					newDraftScope={newDraftScope}
					isolateNewDraftFiles={isolateNewDraftFiles}
					placeholder={placeholder}
					label={composerLabel}
					onSend={sendNewConversation}
					disabledReason={viewOnly ? VIEW_ONLY_CHAT_REASON : chatOff}
					autoFocus={autoFocusComposer}
					busy={false}
					onStop={null}
				/>
			</WorkspaceChatDropZone>
		);
	}

	return (
		<WorkspaceChatDropZone
			className="workspace-chat relative"
			data-testid="workspace-chat"
		>
			{stagedPreview &&
				(stagedPreviewTarget ? (
					createPortal(stagedPreview, stagedPreviewTarget)
				) : (
					<div className="workspace-chat-preview-overlay absolute inset-0 z-10">
						{stagedPreview}
					</div>
				))}
			{hideHeader ? null : (
				<div
					className={
						embedded
							? "workspace-chat-header chat-compact-header"
							: "workspace-chat-header"
					}
					data-embedded={embedded || undefined}
				>
					{embedded ? (
						<>
							<ChatSidebarToggle onClick={onOpenList} />
							<span className="chat-header-context">Workspace /</span>
						</>
					) : (
						<Button
							aria-label="All conversations"
							onClick={onOpenList}
							size="icon-sm"
							variant="ghost"
						>
							<ArrowLeft aria-hidden />
						</Button>
					)}
					<UnreadBadge
						count={unreadElsewhere}
						label="unread in other conversations"
					/>
					<ConversationTitle
						key={conversationId ?? "new"}
						fallback={conversationId ? "Conversation" : "New conversation"}
						onRename={
							conversationId && changeConversation
								? (next) =>
										changeConversation({
											type: "rename_conversation",
											conversationId,
											title: next,
										})
								: null
						}
						title={title}
					/>
					<ConnectionChip client={client} connection={connection} />
					<WorkspaceChatBrief
						key={JSON.stringify([workspaceId, conversationId])}
						workspaceId={workspaceId}
						state={state}
						conversationId={conversationId}
						select={onSelectConversation}
						onFreshChat={onFreshChat ?? (() => onSelectConversation(null))}
						freshChatDisabled={Boolean(onFreshChat) && catchingUp}
						ask={
							connected &&
							!catchingUp &&
							!viewOnly &&
							!chatOff &&
							!running &&
							!state.pendingSend &&
							!isLocalChatModelId(sentModelId ?? shownModelId)
								? send
								: undefined
						}
						canWrite={!viewOnly && state.approvalMode?.mode !== "read_only"}
					/>
					{embedded ? (
						<>
							{conversationId ? <ChatFindButton /> : null}
							{conversationId ? <ChatDetailsButton /> : null}
							<ChatActionsMenu>
								{conversationId && !catchingUp && state.turns.length ? (
									<DropdownMenuItem
										onClick={() => {
											const name = title ?? "Conversation";
											const messages = state.turns.flatMap((turn) => [
												{
													id: turn.turnId,
													role: "user" as const,
													content: turn.text,
													createdAt: turn.startedAt,
												},
												...(turn.added ?? []).map((message) => ({
													id: message.messageId,
													role: "user" as const,
													content: message.text,
													createdAt: message.at,
												})),
												...(turn.reply
													? [
															{
																id: `${turn.turnId}:reply`,
																role: "assistant" as const,
																content: turn.reply,
																createdAt: turn.finishedAt ?? turn.startedAt,
															},
														]
													: []),
											]);
											downloadMarkdownFile(
												conversationMarkdownFilename(name),
												conversationToMarkdown(
													name,
													messages,
													state.hasEarlier
														? "Earlier messages were not loaded and are not included."
														: undefined,
												),
											);
										}}
									>
										Download loaded messages as Markdown
									</DropdownMenuItem>
								) : null}
								{conversationId && changeConversation ? (
									<DropdownMenuItem
										variant="destructive"
										onClick={() => setConfirmingDelete(true)}
									>
										<Trash aria-hidden />
										Delete conversation
									</DropdownMenuItem>
								) : null}
							</ChatActionsMenu>
						</>
					) : conversationId && changeConversation ? (
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										aria-label="Conversation actions"
										size="icon-sm"
										variant="ghost"
									>
										<DotsThree aria-hidden />
									</Button>
								}
							/>
							<DropdownMenuContent>
								<DropdownMenuItem onClick={() => setMovingChat(true)}>
									Move to…
								</DropdownMenuItem>
								{currentConversation ? (
									<DropdownMenuItem
										onClick={() =>
											changeConversation({
												type: "archive_conversation",
												conversationId,
												archived: !currentConversation.archivedAt,
											})
										}
									>
										{currentConversation.archivedAt
											? "Restore conversation"
											: "Archive conversation"}
									</DropdownMenuItem>
								) : null}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
					{!embedded && conversationId && changeConversation ? (
						<WithTooltip label="Delete conversation">
							<Button
								aria-label="Delete conversation"
								onClick={() => setConfirmingDelete(true)}
								size="icon-sm"
								variant="ghost"
							>
								<Trash aria-hidden />
							</Button>
						</WithTooltip>
					) : null}
				</div>
			)}
			{embedded && conversationId ? (
				<ChatDetails>
					<WorkspaceChatDetails turns={catchingUp ? [] : state.turns} />
				</ChatDetails>
			) : null}
			{movingChat && conversationId ? (
				<ChatMoveDialog
					key={conversationId}
					workspaceId={workspaceId}
					conversationId={conversationId}
					onClose={() => setMovingChat(false)}
				/>
			) : null}
			<ConfirmDialog
				key={`delete:${conversationId ?? "new"}`}
				confirmLabel="Delete"
				description={`“${title ?? "Conversation"}” and its messages are deleted for everyone in this workspace. Files it saved stay. This cannot be undone.`}
				destructive
				isPending={false}
				onConfirm={() => {
					if (conversationId)
						changeConversation?.({
							type: "delete_conversation",
							conversationId,
						});
					setConfirmingDelete(false);
				}}
				onOpenChange={setConfirmingDelete}
				open={confirmingDelete}
				pendingLabel="Deleting…"
				title="Delete conversation"
			/>
			<Thread
				workspaceId={workspaceId}
				conversationId={conversationId}
				onInput={(text) => fillComposer.current?.(text, true) ?? false}
				onStartSideChat={
					onStartSideChat && !viewOnly
						? (text) =>
								onStartSideChat(
									text,
									(conclusion) =>
										fillComposer.current?.(`\n\n${conclusion}`, true) ?? false,
								)
						: undefined
				}
				onUseReply={onUseReply}
				emptyText={emptyText}
				starters={starters}
				turns={state.turns}
				firstUnread={firstUnread}
				onCaughtUp={onCaughtUp}
				seen={state.seen}
				browserView={state.browserView}
				canSaveFiles={!viewOnly}
				viewerId={state.viewerId}
				models={state.models}
				queued={state.queued}
				onChangeQueuedMessage={
					!viewOnly && client && !chatOff
						? (change) => {
								const sent = client.changeQueuedMessage(change);
								if (!sent)
									toast.error(
										"The queued message couldn't be changed. Try again when chat reconnects.",
									);
								return sent;
							}
						: undefined
				}
				onTrackWork={
					!viewOnly && !chatOff && client && connection.phase === "open"
						? (offerId, doneWhen, projectId) => {
								if (!client.trackWork(offerId, doneWhen, projectId))
									toast.error(
										"Chat disconnected before the Work Item could be tracked.",
									);
							}
						: undefined
				}
				pendingSend={state.pendingSend}
				sendConnectionOpen={connection.phase === "open"}
				catchingUp={catchingUp && conversationId !== null}
				hasEarlier={state.hasEarlier}
				onLoadEarlier={() => client?.loadEarlier()}
				onPreview={
					!viewOnly && client?.readStaged && state.conversationId
						? (approvalId) => {
								previewTrigger.current =
									document.activeElement instanceof HTMLElement
										? document.activeElement
										: null;
								setPreviewSelection({
									workspaceId,
									conversationId: state.conversationId,
									approvalId,
								});
							}
						: undefined
				}
				onDecide={(approvalId, decision, options) => {
					if (!viewOnly) client?.decideApproval(approvalId, decision, options);
				}}
				onApproveAll={(approvalIds, decision = "approve") => {
					if (!viewOnly) client?.decideApprovals(approvalIds, decision);
				}}
				onContinue={
					!client || chatOff || viewOnly || running || state.pendingSend
						? null
						: continueTurn
				}
				onRetry={
					!client || chatOff || viewOnly || running || state.pendingSend
						? null
						: (turn) =>
								void send(
									turn.text,
									turn.attachments?.map(({ outputId, chatOnly }) => ({
										outputId,
										...(chatOnly ? { chatOnly } : {}),
									})),
									turn.respondingTediId === null
										? WORKSPACE_AGENT
										: turn.respondingTediId,
									turn.turnId,
								)
				}
				onEdit={
					viewOnly || running || state.pendingSend
						? null
						: (turn) => {
								if (fillComposer.current?.(turn.text))
									editingTurnId.current = turn.turnId;
							}
				}
				onStarter={
					viewOnly || connection.phase === "unavailable"
						? null
						: (text) => fillComposer.current?.(text)
				}
			/>
			{connection.phase === "unavailable" ? (
				<Alert
					className="workspace-chat-notice"
					data-testid="workspace-chat-unavailable"
					role="status"
					variant="warning"
					icon={<WarningCircle aria-hidden />}
					description="Workspace chat is unavailable on this origin. Home chat still works."
					action={
						<Button onClick={() => client?.retry()} size="sm" variant="outline">
							Retry
						</Button>
					}
				/>
			) : state.lastError &&
			  state.lastError.code !== "not_connected" &&
			  !viewOnly ? (
				<Alert className="workspace-chat-notice" variant="destructive">
					<WarningCircle aria-hidden />
					<AlertDescription>{state.lastError.message}</AlertDescription>
				</Alert>
			) : null}
			{viewOnly ? null : (
				<ApprovalTray
					key={conversationId ?? "new"}
					approvals={waiting}
					// The object names a new chat before the pane's own id follows.
					conversationId={state.conversationId ?? conversationId}
					run={state.approvalRun}
					notice={state.approvalNotice}
					tediNames={tediNames}
					onDecide={(approvalId, decision) =>
						client?.decideApproval(approvalId, decision)
					}
					onDecideAll={(approvalIds, decision) =>
						client?.decideApprovals(approvalIds, decision)
					}
					onDismissNotice={() => client?.dismissApprovalNotice()}
					onOpenConversation={onSelectConversation}
				/>
			)}
			{viewOnlyNote}
			<Composer
				key="composer"
				client={client}
				draftConversationId={conversationId ?? state.conversationId}
				state={state}
				modelControl={modelControl}
				workspaceId={workspaceId}
				onBrowseResources={onBrowseResources}
				pinnedTediId={pinnedTediId ?? (embedded ? WORKSPACE_AGENT : null)}
				slot={composerSlot}
				newDraftScope={newDraftScope}
				isolateNewDraftFiles={isolateNewDraftFiles}
				placeholder={placeholder}
				label={composerLabel}
				onSend={(text, attachments, tediId, files, focus, backgroundTask) => {
					const editing = editingTurnId.current;
					const lastTurn = state.turns.at(-1)?.turnId;
					const id = send(
						text,
						attachments,
						tediId,
						editing && editing === lastTurn ? editing : undefined,
						files,
						focus,
						backgroundTask,
					);
					if (id) editingTurnId.current = null;
					return id;
				}}
				fillRef={fillComposer}
				disabledReason={
					viewOnly
						? VIEW_ONLY_CHAT_REASON
						: (chatOff ??
							(connection.phase === "unavailable"
								? "Workspace chat is unavailable on this origin. Use Home chat for now."
								: null))
				}
				autoFocus
				busy={running !== null || state.pendingSend !== null}
				onStop={
					running && client && !viewOnly
						? () => client.cancelTurn(running.turnId)
						: null
				}
				usage={
					state.conversationId && (
						<ConversationUsageRing
							key={state.conversationId}
							workspaceId={workspaceId}
							conversationId={state.conversationId}
							minPercent={USAGE_RING_MIN_PERCENT}
							settledRunCount={
								state.turns.filter((turn) => turn.status !== "running").length
							}
						/>
					)
				}
			/>
		</WorkspaceChatDropZone>
	);
}

/** Below this share of the month's credits the usage ring stays hidden. */
const USAGE_RING_MIN_PERCENT = 10;
