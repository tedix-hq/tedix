import type {
	ConversationWorkCard,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { ChatMoveDialog, chatIsMoving } from "./chat-move-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { WorkspaceConnectionLinkCard } from "@/components/workspace-chat-link-card";
import { WorkspaceMoveProposalCard } from "@/components/workspace-chat-move-card";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import { LoadingArea } from "@/components/loading-area";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import {
	desktopDemoChatOff,
	isLocalAiUnavailable,
	localWorkersAiRouteLabel,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import "./workspace-chat.css";
import { RegisteredAppSchedule } from "./workspace-app-connections";
import {
	ArrowDown,
	ArrowLeft,
	CaretRight,
	CheckCircle,
	Code,
	Eye,
	DotsThree,
	Lightbulb,
	Microphone,
	Paperclip,
	PaperPlaneRight,
	PencilSimple,
	GearSix,
	ShieldCheck,
	Trash,
	WarningCircle,
	Wrench,
} from "@phosphor-icons/react";
import {
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	lazy,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import { observeScrollResize } from "@tedix/chat-transport/composer-semantics";
import { ChatSkillPills } from "@/components/chat-skill-picker";
import {
	composerReachableSkills,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import { ChatMarkdown } from "@/components/chat-markdown";
import { UserBubble } from "./workspace-chat-user-message";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { ComposerStopButton } from "@/components/composer-stop-button";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Empty, EmptyTitle } from "@/components/kumo/empty";
import { Loader } from "@/components/kumo/loader";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { ChatCard } from "@/components/workspace-chat-card";
import {
	StagedChangesCard,
	stagedStatus,
} from "@/components/workspace-chat-staged-changes";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { DictationCapture } from "@/components/composer-dictation";
import {
	appendVoiceTranscript,
	dictationSupported,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { ApprovalModePicker } from "@/components/workspace-chat-approval-mode";
import { Link } from "@/components/kumo/link";
import { UnreadBadge } from "@/components/unread-badge";
import { AppEditDiff, AppEditUndo } from "@/components/app-edit-approval";
import {
	appEditRequestFrom,
	publishPendingAppEdits,
} from "@/lib/app-edit-approval";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { mentionedPeople, notifyChatPosted } from "@/lib/workspace-chat-notify";
import { AgentRunCard } from "@/components/agent-run-card";
import { agentRunFromToolResult } from "@/lib/agent-run-result";
import { WorkspaceChatResources } from "@/components/workspace-chat-resources";
import { ReplyApprovalActions } from "@/components/workspace-chat-reply-actions";
import { ConnectionRequestCard } from "@/components/workspace-chat-connect-card";
import { WorkspaceChatAppDraft } from "@/components/workspace-chat-app-draft";
import { TediApprovalCard } from "@/components/workspace-chat-tedi-approval-card";
import {
	PendingChatFiles,
	WorkspaceChatMessageFiles,
} from "@/components/workspace-chat-message-files";
import {
	CHAT_FILE_LIMIT,
	pastedFiles,
	useWorkspaceChatFileDrop,
	useWorkspaceChatUploads,
	type WorkspaceChatComposerFile,
	WorkspaceChatComposerFiles,
	WorkspaceChatDropZone,
} from "@/components/workspace-chat-attach";
import { BROWSER_VIEW_ENTRY } from "@/components/browser-view-app";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { enterAddsLine, isImeComposing } from "@/lib/keyboard";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { useWorkspaceChatFocus } from "@/lib/workspace-chat-focus";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import {
	canvasGadgetsQueryOptions,
	dispatcherHealthQueryOptions,
	modelCatalogQueryOptions,
	osQueryKeys,
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
	tediDetailQueryOptions,
	tediRosterQueryOptions,
	workItemDetailQueryOptions,
	workItemReadinessQueryOptions,
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
	workspaceWorkOfferProjectsQueryOptions,
} from "@/lib/os-query-options";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";
import { OperationPicker } from "@/components/work-operations-shared";
import { useNow } from "@/lib/use-now";
import { useTediNames } from "@/lib/use-tedi-names";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import {
	refForWorkspaceModelId,
	useChatModelPreference,
	workspaceChatModelId,
	workspaceModelIdForRef,
} from "@/lib/use-chat-model-preference";
import { useWorkspaceChat } from "@/lib/use-workspace-chat";
import {
	readWorkspaceChatDraft,
	writeWorkspaceChatDraft,
} from "@/lib/workspace-chat-draft";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import type { createWorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type {
	ConversationChange,
	WorkspaceChatClient,
	WorkspaceChatConnection,
} from "@/lib/workspace-chat-client";
import {
	activeTurn,
	type ChatApproval,
	type ChatStep,
	type ChatToolImage,
	type ChatTurn,
	type WorkspaceChatState,
	elapsedLabel,
	messageAccepted,
	pendingApproval,
	turnDetails,
	waitingForDecision,
	type PendingChatFile,
} from "@/lib/workspace-chat-state";
import {
	AddedMessages,
	QueuedMessages,
	useReturnedMessages,
} from "./workspace-chat-queued";
import {
	WorkspaceChatCommandMenu,
	chatMentionMatches,
	insertChatMention,
	workspaceChatCommand,
} from "./workspace-chat-command-menu";
import {
	ApprovalTray,
	approvalSubject,
} from "@/components/workspace-chat-approval-tray";
import {
	approvalAction,
	approvalTarget,
} from "@/lib/workspace-chat-approval-groups";
import {
	noteAskedTurn,
	receiveWorkspaceChatAsks,
	receiveWorkspaceChatDrafts,
	type WorkspaceChatAsk,
} from "@/lib/workspace-chat-draft-handoff";
import {
	approvalTitle,
	webPageRequest,
} from "@/lib/workspace-chat-web-approval";
import {
	OpenChangedFile,
	OpenCreatedApp,
	ReplyActions,
	formatDayAwareTimestamp,
	StepDetail,
	stepHasDetail,
	SummarisedMarker,
} from "@/components/workspace-chat-step-detail";
import {
	ConversationList,
	type ConversationNotifications,
	ConversationTitle,
} from "@/components/workspace-chat-conversations";
import { VIEW_ONLY_CHAT_REASON } from "@/lib/workspace-view-only";

const WidgetFrame = lazy(async () => ({
	default: (await import("@/components/widget-frame")).WidgetFrame,
}));
const StagedPreview = lazy(async () => ({
	default: (await import("@/components/workspace-chat-staged-preview"))
		.WorkspaceChatStagedPreview,
}));

export type CaughtUpChat = { workspaceId: string; conversationId: string };

export type WorkspaceChatProps = {
	workspaceId: string;
	/** `null` = a fresh conversation; the first turn creates it in the object. */
	conversationId: string | null;
	/** The conversation list replaces the thread. */
	listOpen: boolean;
	onOpenList: () => void;
	onSelectConversation: (conversationId: string | null) => void;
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

/** The picker's value when the person chose the workspace agent itself. */
const WORKSPACE_AGENT = "agent";

/**
 * Who a send names to answer: a tedi, the workspace agent, or nobody, when
 * the workspace's default tedi answers.
 */
function answererFields(
	pinnedTediId: string | null,
	picked: string | undefined,
): { tediId?: string; answerer?: "agent" } {
	const answering = pinnedTediId ?? picked;
	if (!answering) return {};
	return answering === WORKSPACE_AGENT
		? { answerer: "agent" }
		: { tediId: answering };
}

export function WorkspaceChat({
	workspaceId,
	conversationId,
	listOpen,
	onOpenList,
	onSelectConversation,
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
	embedded = false,
	placeholder,
	emptyText,
	starters,
	composerLabel,
	createClient,
}: WorkspaceChatProps) {
	const queryClient = useQueryClient();
	const onOutputChanged = useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() });
	}, [queryClient]);
	const { snapshot, client } = useWorkspaceChat(
		workspaceId,
		conversationId,
		createClient,
		onOutputChanged,
	);
	const { state, connection, catchingUp } = snapshot;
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
	useEffect(() => {
		onConversations?.(state.conversations);
	}, [onConversations, state.conversations]);
	const tediNames = useTediNames();
	const modelPreference = useChatModelPreference();
	// A chat with a tedi, or in the person's own private workspace, starts on
	// the administrator's default model for a person's chat.
	const pinnedTediId = useWorkspaceAgent ? WORKSPACE_AGENT : tediId;
	const personChat = Boolean(tediId) || modelDefault === "personChat";
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
		enabled: personChat,
	});
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [pickedModel, setPickedModel] = useState<{
		conversationId: string | null;
		id: string;
	} | null>(null);
	const saveModelPreference = modelPreference.save;
	const selectModel = useCallback(
		(value: string) => {
			setPickedModel({ conversationId, id: value });
			// A pick in a person's chat stays in that chat: the remembered
			// model belongs to the ordinary workspace chats.
			if (!personChat) saveModelPreference(refForWorkspaceModelId(value));
		},
		[conversationId, personChat, saveModelPreference],
	);
	const pickedHere =
		pickedModel?.conversationId === conversationId ? pickedModel.id : null;
	const lastAnswered =
		state.turns.findLast((turn) => turn.model)?.model ?? null;
	const modelId = workspaceChatModelId({
		offered: state.models,
		pickedHere,
		lastAnswered,
		remembered: workspaceModelIdForRef(
			personChat
				? (modelCatalog.data?.personChatModelRef ?? null)
				: modelPreference.modelRef,
		),
	});
	// A person's chat names a model only when the person picked one here or
	// the conversation already has one. Otherwise the workspace applies the
	// administrator's default, also when this page has not loaded it yet.
	const sentModelId = personChat
		? workspaceChatModelId({
				offered: state.models.filter(
					({ id }) => id === pickedHere || id === lastAnswered,
				),
				pickedHere,
				lastAnswered,
				remembered: null,
			})
		: modelId;
	// Until the default is known, the picker of a person's chat shows no
	// model instead of the first offered one.
	const shownModelId =
		personChat && !sentModelId && modelCatalog.isPending ? undefined : modelId;
	const selectedModel = state.models.find((model) => model.id === shownModelId);
	const modelControl = state.models.length ? (
		<Select
			value={shownModelId ?? null}
			onValueChange={(value) => {
				if (value) selectModel(value);
			}}
			disabled={connection.phase !== "open"}
		>
			<SelectTrigger
				aria-label="Model"
				className="workspace-chat-meta-button"
				size="sm"
				title={selectedModel?.label}
			>
				<SelectValue>
					{selectedModel ? shortModelName(selectedModel.label) : null}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{state.models.map((model) => (
					<SelectItem key={model.id} value={model.id}>
						{model.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	) : null;
	const running = activeTurn(state);
	const approval = pendingApproval(running);
	// Approvals from across the workspace sit above the composer. Staged
	// changes stay on their conversation's review card.
	const waiting = waitingForDecision(state);
	const connected = connection.phase === "open";
	useEffect(() => {
		const edits = state.turns.flatMap((turn) =>
			turn.approvals.flatMap((item) => {
				const request = appEditRequestFrom(item.input);
				return request && item.decision === null && !item.execution
					? [
							{
								...request,
								workspaceId,
								approvalId: item.approvalId,
								decide: (decision: "approve" | "deny") =>
									client?.decideApproval(item.approvalId, decision),
							},
						]
					: [];
			}),
		);
		publishPendingAppEdits(edits);
		return () => publishPendingAppEdits([]);
	}, [state.turns, client, workspaceId]);

	// Tell the page when the conversation moves, so unread state is re-read
	// once per turn rather than on every streamed word.
	const activity = `${state.conversationId ?? ""}:${state.turns.length}:${running ? "running" : "idle"}:${approval ? "asking" : ""}`;
	const lastActivity = useRef<string | null>(null);
	// Set when this tab posts; once the post has a conversation, the server is
	// asked to notify the people it mentions or who took part.
	const directory = useContext(WorkActorDirectoryContext);
	const postedMentions = useRef<string[] | null>(null);
	const notePost = useCallback(
		(text: string) => {
			const people: Array<[string, string]> = [];
			for (const [key, profile] of directory)
				if (key.startsWith("user:") && profile.name)
					people.push([key.slice("user:".length), profile.name]);
			postedMentions.current = mentionedPeople(text, people);
		},
		[directory],
	);
	const activeConversation = state.conversationId;
	useEffect(() => {
		if (!activeConversation || postedMentions.current === null) return;
		notifyChatPosted({
			workspaceId,
			conversationId: activeConversation,
			mentionedUserIds: postedMentions.current,
		});
		postedMentions.current = null;
	}, [activity, activeConversation, workspaceId]);
	useEffect(() => {
		if (catchingUp) return;
		const previous = lastActivity.current;
		lastActivity.current = activity;
		if (previous !== null && previous !== activity) onActivity?.();
	}, [activity, catchingUp, onActivity]);
	const unreadElsewhere = [...(unreadByConversation ?? [])].reduce(
		(sum, [id, count]) => (id === conversationId ? sum : sum + count),
		0,
	);

	// The object names the conversation on the first accepted turn.
	const announced = useRef<string | null>(null);
	useEffect(() => {
		const assigned = client?.getConversationId() ?? null;
		if (
			conversationId === null &&
			assigned !== null &&
			announced.current !== assigned
		) {
			announced.current = assigned;
			onConversationCreated?.(assigned);
		}
	}, [client, conversationId, onConversationCreated, state.conversationId]);

	const chatOff = isLocalAiUnavailable()
		? (desktopDemoChatOff() ?? LOCAL_AI_UNAVAILABLE)
		: loadingRecipient
			? "Loading recipient…"
			: null;
	const send = useCallback(
		(
			text: string,
			attachments?: WorkspaceChatAttachmentInput[],
			tediId?: string,
			retryOfTurnId?: string,
			files?: PendingChatFile[],
			focus?: WorkspaceChatFocus,
		) => {
			const trimmed = text.trim();
			if (!trimmed || !client || viewOnly || chatOff) return;
			notePost(trimmed);
			return client.sendTurn({
				text: trimmed,
				...(retryOfTurnId ? { retryOfTurnId } : {}),
				...answererFields(pinnedTediId, tediId),
				...(sentModelId ? { modelId: sentModelId } : {}),
				...(attachments?.length ? { attachments } : {}),
				...(files?.length ? { pendingFiles: files } : {}),
				...(focus ? { focus } : {}),
			});
		},
		[client, sentModelId, notePost, pinnedTediId, viewOnly, chatOff],
	);
	// A workspace app asks the agent for the person using it: sent at once as
	// their own message, in a new conversation or the one shown here. Only the
	// workspace's own chat takes asks, never a chat with a pinned tedi.
	const takeAsk = useRef<((ask: WorkspaceChatAsk) => string) | null>(null);
	takeAsk.current =
		client && !chatOff && !viewOnly && !pinnedTediId && !embedded
			? (ask) => {
					const fresh = ask.conversation === "new" || conversationId === null;
					if (fresh) onSelectConversation(null);
					notePost(ask.text);
					return client.sendTurn({
						text: ask.text,
						...(fresh ? { newConversation: true } : {}),
						...(sentModelId ? { modelId: sentModelId } : {}),
						fromAppId: ask.fromAppId,
					});
				}
			: null;
	const takesAsks = takeAsk.current !== null;
	useEffect(() => {
		if (!takesAsks) return;
		return receiveWorkspaceChatAsks(workspaceId, (ask) =>
			takeAsk.current!(ask),
		);
	}, [takesAsks, workspaceId]);
	// An ask sent while a turn worked is answered by that turn.
	useEffect(() => {
		for (const turn of state.turns) {
			const status = {
				status:
					turn.status === "cancelled"
						? ("error" as const)
						: turn.status === "running" || turn.status === "retrying"
							? ("running" as const)
							: turn.status,
				text: turn.reply,
			};
			noteAskedTurn(turn.turnId, status);
			for (const added of turn.added ?? [])
				noteAskedTurn(added.messageId, status);
		}
	}, [state.turns]);
	const viewOnlyNote = viewOnly ? (
		<p
			className="workspace-chat-view-only"
			data-testid="workspace-chat-view-only"
			role="status"
		>
			{VIEW_ONLY_CHAT_REASON}
		</p>
	) : null;
	useEffect(() => {
		if (!client || !onSendMessageReady) return;
		onSendMessageReady(send);
		return () => onSendMessageReady(() => {});
	}, [client, onSendMessageReady, send]);

	const title =
		state.conversations.find(
			(conversation) => conversation.id === conversationId,
		)?.title ?? null;
	const changeConversation = useMemo(
		() =>
			client && connected && !viewOnly
				? (change: ConversationChange) => client.changeConversation(change)
				: null,
		[client, connected, viewOnly],
	);
	// The open conversation was deleted, here or by someone else.
	const [movingChat, setMovingChat] = useState(false);
	const deleted = state.lastError?.code === "conversation_deleted";
	const leftDeleted = useRef<WorkspaceChatClient | null>(null);
	useEffect(() => {
		if (!deleted || leftDeleted.current === client) return;
		if (conversationId) {
			if (chatIsMoving(workspaceId, conversationId)) return;
			removeRecentWorkspaceChat(queryClient, workspaceId, conversationId);
		}
		leftDeleted.current = client;
		onSelectConversation(null);
		onOpenList();
	}, [
		deleted,
		client,
		conversationId,
		workspaceId,
		queryClient,
		onSelectConversation,
		onOpenList,
	]);

	const loadingConversations =
		!state.conversationsLoaded &&
		connection.phase !== "unavailable" &&
		connection.phase !== "closed";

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
					placeholder={placeholder}
					label={composerLabel}
					onSend={(text, attachments, tediId, files, focus) => {
						if (viewOnly || chatOff) return undefined;
						onSelectConversation(null);
						notePost(text);
						return client?.sendTurn({
							text,
							newConversation: true,
							...answererFields(pinnedTediId, tediId),
							...(sentModelId ? { modelId: sentModelId } : {}),
							...(attachments?.length ? { attachments } : {}),
							...(files?.length ? { pendingFiles: files } : {}),
							...(focus ? { focus } : {}),
						});
					}}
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
			<div
				className="workspace-chat-header"
				data-embedded={embedded || undefined}
			>
				<Button
					aria-label="All conversations"
					className={embedded ? "md:hidden" : undefined}
					onClick={onOpenList}
					size="icon-sm"
					variant="ghost"
				>
					<ArrowLeft aria-hidden />
				</Button>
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
				{!embedded && conversationId && changeConversation ? (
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
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
				{conversationId && changeConversation ? (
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
			{movingChat && conversationId ? (
				<ChatMoveDialog
					key={conversationId}
					workspaceId={workspaceId}
					conversationId={conversationId}
					onClose={() => setMovingChat(false)}
				/>
			) : null}
			<ConfirmDialog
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
						: (turn) =>
								void client.sendTurn({
									text: "Continue",
									continueOfTurnId: turn.turnId,
									...answererFields(
										pinnedTediId,
										turn.respondingTediId === null
											? WORKSPACE_AGENT
											: turn.respondingTediId,
									),
									...(sentModelId ? { modelId: sentModelId } : {}),
								})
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
				placeholder={placeholder}
				label={composerLabel}
				onSend={(text, attachments, tediId, files, focus) => {
					const editing = editingTurnId.current;
					const lastTurn = state.turns.at(-1)?.turnId;
					const id = send(
						text,
						attachments,
						tediId,
						editing && editing === lastTurn ? editing : undefined,
						files,
						focus,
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

/**
 * A model's name without its provider or path, so the line under the message
 * box stays short: "Workers AI: @cf/meta/llama-4" reads "llama-4".
 */
function shortModelName(label: string): string {
	const name = label.slice(label.lastIndexOf(": ") + 1).trim();
	return name.slice(name.lastIndexOf("/") + 1) || label;
}

/** How long a dropped connection stays silent, so a blip shows nothing. */
export const RECONNECTING_NOTICE_DELAY_MS = 1_500;

/**
 * The one sign of the connection, and only after it was lost: nothing while
 * the chat first connects or moves to another conversation. An inline chip,
 * never a banner, so the layout does not jump.
 */
function ConnectionChip({
	client,
	connection,
}: {
	client: WorkspaceChatClient | null;
	connection: WorkspaceChatConnection;
}) {
	const opened = useRef<WorkspaceChatClient | null>(null);
	if (connection.phase === "open") opened.current = client;
	const dropped =
		client !== null &&
		opened.current === client &&
		(connection.phase === "reconnecting" || connection.phase === "connecting");
	const [shown, setShown] = useState(false);
	useEffect(() => {
		if (!dropped) {
			setShown(false);
			return;
		}
		const timer = setTimeout(
			() => setShown(true),
			RECONNECTING_NOTICE_DELAY_MS,
		);
		return () => clearTimeout(timer);
	}, [dropped]);
	if (!dropped || !shown) return null;
	return (
		<span
			className="workspace-chat-connection"
			data-testid="workspace-chat-connection"
			role="status"
		>
			<span className="workspace-chat-connection-dot" aria-hidden />
			Reconnecting…
		</span>
	);
}

/** Below this share of the month's credits the usage ring stays hidden. */
const USAGE_RING_MIN_PERCENT = 10;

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

type ThreadPosition = {
	top: number;
	turnId?: string;
	offset?: number;
};

// Missing entries follow the end, including when a new conversation opens.
const threadPositions = new Map<string, ThreadPosition>();

function Thread({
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
}) {
	const tediNames = useTediNames();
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
							<UserBubble text={pendingSend.text} sentAt={pendingSend.sentAt}>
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

/** Approves every listed proposal of one reply together. */
type ApproveAll = (
	approvalIds: string[],
	decision?: "approve" | "deny",
) => void;

type RetryTurn = (turn: ChatTurn) => void;

/**
 * The conversation's one review card: every staged change and app draft,
 * shown under the latest turn that staged a change.
 */
type StagedReview = {
	turnId: string;
	approvals: ChatApproval[];
	appDrafts: NonNullable<ChatTurn["appDrafts"]>;
};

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

function createdGadgets(turn: ChatTurn) {
	const gadgets = new Map<string, string>();
	for (const step of turn.steps) {
		if (step.tool !== "apps.create" || step.status !== "ok" || !step.result)
			continue;
		try {
			const app = JSON.parse(step.result);
			if (typeof app?.id === "string" && app.id && typeof app.name === "string")
				gadgets.set(app.id, app.name);
		} catch {
			// A partial event cannot identify the gadget.
		}
	}
	for (const approval of turn.approvals) {
		if (approval.execution?.app) gadgets.delete(approval.execution.app.appId);
	}
	return gadgets;
}

function launchedRuns(turn: ChatTurn) {
	return new Map(
		turn.steps.flatMap((step) => {
			if (step.tool !== "work.startRun" || step.status !== "ok") return [];
			const run = agentRunFromToolResult(step.result);
			return run ? [[run.workItemId, run] as const] : [];
		}),
	);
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
				? "Queued · a runner reported a service problem"
				: problem === "sign_in"
					? "Queued · a runner reported a sign-in problem"
					: "Queued for a runner";
	} else if (item && !item.executorId) status = "Needs someone to run it";
	else if (isError) status = "Could not check why this task is waiting";

	return status ? (
		<Text role="caption" tone="secondary">
			{status}
		</Text>
	) : null;
}

function LinkedWorkCard({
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

function WorkOfferCard({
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
				<Text role="caption" tone="secondary">
					Loading projects…
				</Text>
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

function TurnView({
	showPrompt,
	onTrackWork,
	reports,
	unreadDivider,
	unreadPart,
	unreadReportTurnId,
	workspaceId,
	canSaveFiles,
	viewerId,
	turn,
	browserView,
	tediNames,
	modelLabel,
	onDecide,
	onApproveAll,
	onPreview,
	review,
	appDraftsInReview,
	onContinue,
	onRetry,
	onEdit,
}: {
	showPrompt: boolean;
	onTrackWork?: (offerId: string, doneWhen: string, projectId?: string) => void;
	reports: ReadonlyMap<string, ChatTurn[]>;
	unreadDivider: ReactNode;
	unreadPart?: WorkspaceUnreadAnchor["part"] | "report";
	unreadReportTurnId?: string;
	workspaceId: string;
	canSaveFiles: boolean;
	/** The person reading; their own messages carry no name. */
	viewerId: string | null;
	turn: ChatTurn;
	browserView: GuestBrowserView | null;
	tediNames: Record<string, string>;
	/** The catalog name of the model that answered, else its id. */
	modelLabel: string | undefined;
	onDecide: DecideApproval;
	onApproveAll: ApproveAll;
	onPreview?: (approvalId: string) => void;
	/** The conversation's review card, when it belongs under this turn. */
	review: StagedReview | null;
	/** App drafts are listed on the review card, not under their turns. */
	appDraftsInReview: boolean;
	onContinue: (() => void) | null;
	/** Sends this turn's message again; only on the newest turn, `null` while busy. */
	onRetry: RetryTurn | null;
	/** Edits the latest turn from its visible prompt. */
	onEdit: (() => void) | null;
}) {
	const running = turn.status === "running";
	const stopped = turn.status === "cancelled" || turn.status === "error";
	const settled = turn.status === "done" || stopped;
	// Historical replies should stay quiet when they first appear.
	const wasSettled = useRef(settled);
	const [announcement, setAnnouncement] = useState("");
	useEffect(() => {
		if (!settled) setAnnouncement("");
		else if (!wasSettled.current)
			setAnnouncement(stopped ? "Reply stopped" : "Reply finished");
		wasSettled.current = settled;
	}, [settled, stopped]);
	const startedAt = Date.parse(turn.startedAt);
	const waiting = turn.approvals.find((approval) => approval.decision === null);
	const agentRuns = launchedRuns(turn);
	for (const id of Object.keys(turn.workCards ?? {})) agentRuns.delete(id);

	// A coding run's card says where it runs; only a direct call names the Mac.
	const ranOn = agentRuns.size ? null : machineLabel(turn.steps);
	const [approvingAll, setApprovingAll] = useState<readonly string[]>([]);
	// Staged changes are decided on the conversation's review card.
	const held = turn.approvals.filter((approval) => !approval.staged);
	const staged = turn.approvals.filter((approval) => approval.staged);
	const reviewResult =
		settled &&
		staged.some(
			(approval) => approval.execution || approval.decision === "deny",
		)
			? staged.map((approval) => ({
					id: approval.approvalId,
					text: `${stagedStatus(approval).label}: ${approval.title}`,
				}))
			: null;
	const own =
		turn.authorKind === "person" &&
		(turn.authorId === "" || turn.authorId === viewerId);
	const thought = running ? null : thoughtMs(turn);
	const sendAgain =
		onRetry && turn.text && !turn.handedFrom && !turn.runReport
			? () => onRetry(turn)
			: null;
	return (
		<article
			className="workspace-chat-turn"
			data-chat-turn-id={turn.turnId}
			data-status={turn.status}
			data-testid="workspace-chat-turn"
		>
			<div
				aria-live="polite"
				className="sr-only"
				data-testid="workspace-chat-reply-status"
				role="status"
			>
				{announcement}
			</div>
			{turn.summarizedEarlier ? <SummarisedMarker /> : null}
			{unreadPart === "message" ? unreadDivider : null}
			{turn.handedFrom || turn.runReport ? (
				<Text role="caption" tone="secondary">
					{turn.text}
				</Text>
			) : showPrompt && turn.text ? (
				<>
					{turn.authorId && !own ? (
						<WorkspaceChatAuthor
							id={turn.authorId}
							kind={turn.authorKind}
							tediNames={tediNames}
						/>
					) : null}
					<UserBubble
						text={turn.text}
						sentAt={own ? startedAt : undefined}
						onEdit={own ? onEdit : null}
					/>
					{turn.fromAppId ? (
						<AskedFromApp workspaceId={workspaceId} appId={turn.fromAppId} />
					) : null}
					<WorkspaceChatFocusChip focus={turn.focus} />
				</>
			) : null}
			<WorkspaceChatMessageFiles
				workspaceId={workspaceId}
				files={showPrompt ? turn.attachments : undefined}
				chat={
					turn.attachmentSeq
						? { conversationId: turn.conversationId, seq: turn.attachmentSeq }
						: undefined
				}
				canSave={canSaveFiles}
			/>
			<AddedMessages
				messages={turn.added}
				workspaceId={workspaceId}
				canSaveFiles={canSaveFiles}
				tediNames={tediNames}
				viewerId={viewerId}
			/>
			<div className="workspace-chat-reply" key={turn.replyKey}>
				{unreadPart === "reply" ? unreadDivider : null}
				{turn.respondingTediId ? (
					<WorkspaceChatAuthor
						id={turn.respondingTediId}
						kind="tedi"
						tediNames={tediNames}
					/>
				) : turn.respondingTediId === null ? (
					<Text as="span" role="caption" tone="secondary">
						Workspace agent
					</Text>
				) : null}
				{turn.answererNote ? (
					<Text role="caption" tone="secondary">
						{turn.answererNote}
					</Text>
				) : null}
				{thought !== null ? (
					<Text
						role="caption"
						tone="secondary"
						data-testid="workspace-chat-thought"
					>
						Thought for {elapsedLabel(thought)}
					</Text>
				) : null}
				{browserView ? (
					<WorkspaceAppRenderer
						manifest={{ entry: BROWSER_VIEW_ENTRY, capabilities: [] }}
						browserView={browserView}
					/>
				) : null}
				{turn.steps.length > 0 ? (
					<Activity
						steps={turn.steps}
						approvals={turn.approvals}
						ranOn={ranOn}
					/>
				) : null}
				{Array.from(createdGadgets(turn), ([appId, name]) => (
					<ChatCard
						key={appId}
						title={name}
						actions={
							<OpenCreatedApp
								workspaceId={workspaceId}
								appId={appId}
								name={name}
							/>
						}
					/>
				))}
				{review ? (
					<StagedChangesCard
						workspaceId={workspaceId}
						approvals={review.approvals}
						appDrafts={review.appDrafts}
						viewerId={viewerId}
						onPreview={onPreview}
						onDecide={(approvalId, decision) => onDecide(approvalId, decision)}
						onDecideAll={(approvalIds, decision) =>
							onApproveAll(approvalIds, decision)
						}
					/>
				) : null}
				{held.map((approval) => (
					<ApprovalCard
						approval={approval}
						workspaceId={workspaceId}
						key={approval.approvalId}
						onDecide={onDecide}
						approving={approvingAll.includes(approval.approvalId)}
						canAlwaysAllow={
							viewerId === turn.authorId &&
							approval.canAlwaysAllowCommand === true
						}
					/>
				))}
				<ReplyApprovalActions
					workspaceId={workspaceId}
					approvals={turn.approvals}
					approvingAll={held.some(
						(approval) =>
							approval.decision === null &&
							approvingAll.includes(approval.approvalId),
					)}
					onApproveAll={(approvalIds) => {
						setApprovingAll(approvalIds);
						onApproveAll(approvalIds);
					}}
				/>
				{reviewResult ? (
					<div className="workspace-chat-prose">
						{reviewResult.map(({ id, text }) => (
							<p key={id}>{text}</p>
						))}
						{turn.reply ? (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Reply before review
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<ChatMarkdown content={turn.reply} />
								</CollapsibleDefaultContent>
							</Collapsible>
						) : null}
					</div>
				) : turn.reply ? (
					<div
						className="workspace-chat-prose"
						data-streaming={!turn.replyDone}
					>
						{turn.plainNotice ? (
							<p>{turn.reply}</p>
						) : (
							<ChatMarkdown content={turn.reply} />
						)}
					</div>
				) : null}
				{Object.values(turn.workCards ?? {}).map(({ card }) => (
					<LinkedWorkCard key={card.workItemId} card={card}>
						{reports.get(card.workItemId)?.map((report) => (
							<div key={report.turnId}>
								{report.turnId === unreadReportTurnId ? unreadDivider : null}
								<Text as="span" role="caption" tone="secondary">
									<time dateTime={report.startedAt}>
										{formatDayAwareTimestamp(Date.parse(report.startedAt))}
									</time>
								</Text>
								<div className="workspace-chat-prose">
									<ChatMarkdown content={report.reply} />
								</div>
							</div>
						))}
					</LinkedWorkCard>
				))}
				{Object.entries(turn.workOffers ?? {}).map(([offerId, draft]) =>
					turn.workCards?.[offerId] ? null : (
						<WorkOfferCard
							key={offerId}
							draft={draft}
							workspaceId={workspaceId}
							onTrack={
								viewerId === turn.authorId && onTrackWork
									? (doneWhen, projectId) =>
											onTrackWork(offerId, doneWhen, projectId)
									: undefined
							}
						/>
					),
				)}
				{turn.agentRunAsk ? (
					<ul
						className="m-0 grid list-none gap-2 p-0"
						aria-label="Run question"
					>
						<AgentRunCard agentRun={turn.agentRunAsk} />
					</ul>
				) : null}
				{agentRuns.size > 0 ? (
					<ul className="m-0 grid list-none gap-2 p-0" aria-label="Coding runs">
						{[...agentRuns.values()].map((run) => (
							<AgentRunCard key={run.workItemId} agentRun={run}>
								{reports.get(run.workItemId)?.map((report) => (
									<div className="workspace-chat-prose" key={report.turnId}>
										{report.turnId === unreadReportTurnId
											? unreadDivider
											: null}
										{report.plainNotice ? (
											<p>{report.reply}</p>
										) : (
											<ChatMarkdown content={report.reply} />
										)}
									</div>
								))}
							</AgentRunCard>
						))}
					</ul>
				) : null}
				{turn.status === "done" &&
					turn.moveProposals?.map((proposal) => (
						<WorkspaceMoveProposalCard
							key={proposal.requestId}
							workspaceId={workspaceId}
							proposal={proposal}
						/>
					))}
				{turn.connectionProposals?.map((request) => (
					<WorkspaceConnectionLinkCard
						key={request.requestId}
						workspaceId={workspaceId}
						request={request}
					/>
				))}
				{(appDraftsInReview ? [] : (turn.appDrafts ?? [])).map((draft) => (
					<WorkspaceChatAppDraft
						key={draft.proposalId}
						workspaceId={workspaceId}
						draft={draft}
					/>
				))}
				{turn.connectionRequests?.map((request) => (
					<ConnectionRequestCard request={request} key={request.requestId} />
				))}
				{turn.tediApprovals?.map((request) => (
					<TediApprovalCard request={request} key={request.approvalId} />
				))}
				{turn.schedules?.map((run) => (
					<RegisteredAppSchedule
						key={`${run.gadgetId}:${run.triggerId}`}
						workspaceId={workspaceId}
						{...run}
					/>
				))}
				{turn.views?.map((view) => (
					<div
						className="workspace-chat-view"
						data-testid="workspace-chat-view"
						key={view.viewId}
					>
						<Suspense
							fallback={<LoadingArea className="h-24" label="Opening view" />}
						>
							<WidgetFrame
								appSlug={view.appSlug}
								resourceUri={view.resourceUri}
								title={view.title}
								toolResult={view.toolResult}
								unavailable={
									<Text role="caption" tone="secondary">
										This view could not be loaded.
									</Text>
								}
							/>
						</Suspense>
					</div>
				))}
				{turn.images?.map((image) => (
					<ToolImage image={image} key={image.imageId} />
				))}
				{stopped ? (
					<TurnStopped
						turn={turn}
						onContinue={partialReply(turn) ? onContinue : null}
						onRetry={sendAgain}
					/>
				) : null}
				{turn.status === "retrying" ? (
					<div role="status">
						<Text role="caption" tone="secondary">
							Retrying reply…
						</Text>
					</div>
				) : running && turn.runner && !turn.reply ? (
					<div role="status" data-testid="workspace-chat-runner">
						<Text role="caption" tone="secondary">
							{turn.runner.state === "waiting"
								? `Waiting for your Mac (${turn.runner.machine})`
								: `${turn.runner.machine} is answering…`}
						</Text>
					</div>
				) : waiting || turn.status === "waiting" ? (
					<footer
						className="workspace-chat-turn-footer"
						data-testid="workspace-chat-timer"
					>
						<Badge variant="warning">
							<Link
								variant="current"
								href={
									waiting ? `#approval-${waiting.approvalId}` : turn.approvalUrl
								}
							>
								Waiting for approval
							</Link>
						</Badge>
					</footer>
				) : running ? (
					<Working label="Working" since={startedAt} />
				) : (
					<ReplyActions
						text={
							reviewResult?.map(({ text }) => text).join("\n") ??
							(turn.reply && turn.replyDone ? turn.reply : null)
						}
						startedAt={startedAt}
						details={turnDetails(turn, modelLabel)}
						onRetry={stopped ? null : sendAgain}
					/>
				)}
			</div>
		</article>
	);
}

/** The connected computer a turn's code ran on, from its last machine step. */
function machineLabel(steps: ChatStep[]): string | null {
	const step =
		steps.findLast((step) => step.tool === "machine.call") ??
		steps.findLast((step) => step.tool === "machine.read");
	if (!step) return null;
	const input = step.input;
	return input &&
		typeof input === "object" &&
		"machine" in input &&
		typeof input.machine === "string"
		? input.machine
		: "a connected computer";
}

/**
 * How long the agent took before its first step or word. The wire carries
 * no reasoning text, so this is the whole of what the thread can say about
 * the agent's thinking. Under a second says nothing.
 */
function thoughtMs(turn: ChatTurn): number | null {
	const firsts = [turn.steps[0]?.startedAt, turn.replyStartedAt]
		.filter((at) => at !== undefined)
		.map((at) => Date.parse(at))
		.filter(Number.isFinite);
	if (firsts.length === 0) return null;
	const thought = Math.min(...firsts) - Date.parse(turn.startedAt);
	return thought >= 1_000 ? thought : null;
}

/** Something of the reply happened before it stopped, so Continue can pick it up. */
function partialReply(turn: ChatTurn): boolean {
	return (
		turn.reply.trim() !== "" ||
		turn.steps.some((step) => step.status === "ok") ||
		turn.approvals.some((approval) => approval.execution?.status === "applied")
	);
}

/**
 * Remove retry advice when neither Retry nor Continue is available.
 */
function withoutRetryAdvice(line: string): string {
	const kept = (line.match(/[^.!?]+[.!?]+/g) ?? [line])
		.map((sentence) => sentence.trim())
		.filter((sentence) => !/\btry again\b/i.test(sentence));
	return kept.join(" ") || "This reply stopped.";
}

/**
 * A reply that stopped: one plain line with Continue or Retry. A failed reply
 * keeps the step it stopped on and a reference to quote to support behind
 * "Details"; the line already says what went wrong, and the recorded error
 * stays with the workspace.
 */
function TurnStopped({
	turn,
	onContinue,
	onRetry,
}: {
	turn: ChatTurn;
	onContinue: (() => void) | null;
	onRetry: (() => void) | null;
}) {
	const failed = turn.status === "error";
	// Only the workspace's own sorting makes the text safe to show as it is.
	const said = !failed
		? "Stopped."
		: turn.errorKind && turn.error
			? turn.error
			: "Something went wrong, so this reply stopped. Try again.";
	const line = onRetry || onContinue ? said : withoutRetryAdvice(said);
	const lastStep = turn.steps.at(-1);
	const failedStep = lastStep?.status === "error" ? lastStep : null;
	return (
		<div
			className="workspace-chat-stopped"
			data-testid="workspace-chat-turn-stopped"
		>
			<div className="workspace-chat-stopped-line">
				<Text as="span" role="caption" tone="secondary">
					{line}
				</Text>
				{onContinue ? (
					<Button onClick={onContinue} size="xs" variant="outline">
						Continue
					</Button>
				) : null}
				{onRetry ? (
					<Button onClick={onRetry} size="xs" variant="ghost">
						Retry
					</Button>
				) : null}
			</div>
			{failed ? (
				<Collapsible>
					<CollapsibleTrigger className="workspace-chat-stopped-toggle">
						Details
						<CaretRight aria-hidden className="workspace-chat-caret" />
					</CollapsibleTrigger>
					<CollapsibleContent>
						<dl className="workspace-chat-stopped-details">
							{failedStep ? (
								<>
									<dt>Stopped at</dt>
									<dd>{failedStep.label}</dd>
								</>
							) : null}
							<dt>Reference</dt>
							<dd>
								<ClipboardText
									size="sm"
									text={turn.turnId}
									textToCopy={turn.turnId}
								/>
							</dd>
						</dl>
					</CollapsibleContent>
				</Collapsible>
			) : null}
		</div>
	);
}

/** Under a message an app sent for the person: which app it came from. */
function AskedFromApp({
	workspaceId,
	appId,
}: {
	workspaceId: string;
	appId: string;
}) {
	const apps = useQuery(canvasGadgetsQueryOptions(workspaceId));
	const name = apps.data?.items.find((app) => app.id === appId)?.name;
	return (
		<div
			className="workspace-chat-user"
			data-testid="workspace-chat-asked-from"
		>
			<Text role="caption" tone="secondary">
				Asked from {name ?? "a workspace app"}
			</Text>
		</div>
	);
}

/** The thread's one sign that something is under way, with how long. */
function Working({ label, since }: { label: string; since: number }) {
	const now = useNow(true);
	return (
		<div
			className="workspace-chat-working"
			data-testid="workspace-chat-working"
			role="status"
		>
			<Loader size={14} />
			<Text as="span" role="caption" tone="secondary">
				{label} · {elapsedLabel(now - since)}
			</Text>
		</div>
	);
}

const STEP_ICON = {
	read: Eye,
	write: PencilSimple,
	code: Code,
	tool: Wrench,
	think: Lightbulb,
} as const;

function approvalStatus(approval: ChatApproval) {
	if (approval.execution?.status === "applied") return "Applied";
	if (approval.execution?.status === "failed") return "Failed";
	if (approval.decision === "deny") return "Denied";
	if (approval.automatic) return "Applying…";
	if (approval.decision === "approve") return "Approved";
	return "Waiting for approval";
}

function approvalBadge(approval: ChatApproval): BadgeVariant {
	if (approval.execution?.status === "applied") return "success";
	if (approval.execution?.status === "failed") return "error";
	if (approval.decision === null && !approval.automatic) return "warning";
	return "secondary";
}

/** One clause per kind of step: "read 3 items", "ran 1 script". */
const STEP_COUNT: Record<ChatStep["kind"], ((count: number) => string) | null> =
	{
		read: (count) => `read ${count} ${count === 1 ? "item" : "items"}`,
		write: (count) => `made ${count} ${count === 1 ? "change" : "changes"}`,
		code: (count) => `ran ${count} ${count === 1 ? "script" : "scripts"}`,
		tool: (count) => `used ${count} ${count === 1 ? "tool" : "tools"}`,
		think: () => "summarised the conversation",
	};

/**
 * Summarize the work done; the expanded list keeps the individual calls. A
 * step that did not work counts as nothing done: when the last one failed
 * the line names it, and the trigger's "Failed" badge says how it ended.
 */
function stepsSummary(
	steps: readonly ChatStep[],
	failed: boolean,
	approvalTitle?: string,
): string {
	const failedStep = failed
		? steps.findLast((step) => step.status === "error")
		: undefined;
	const done = steps.filter((step) => step.status === "ok");
	const line = countSteps(done);
	if (failedStep)
		return line ? `${line} · ${failedStep.label}` : failedStep.label;
	if (!line)
		return (
			approvalTitle ??
			(steps.length === 1 ? steps[0]!.label : `${steps.length} steps`)
		);
	return line;
}

/** "Read 3 items, ran 1 script", or "" when no step counts. */
function countSteps(steps: readonly ChatStep[]): string {
	const counts = new Map<ChatStep["kind"], number>();
	for (const step of steps) {
		// Writing the next script is the agent thinking, not a step of its own.
		if (step.kind === "code" && step.tool !== "run_code") continue;
		counts.set(step.kind, (counts.get(step.kind) ?? 0) + 1);
	}
	if (counts.has("read") || counts.has("write")) counts.delete("code");
	const line = [...counts]
		.map(([kind, count]) => STEP_COUNT[kind]?.(count))
		.filter(Boolean)
		.join(", ");
	return line.charAt(0).toUpperCase() + line.slice(1);
}

/**
 * The steps of one turn folded into one line. Only the person's click opens
 * the list, never a running, failed or waiting step. While the turn works,
 * the line names the current step.
 */
function Activity({
	steps: recordedSteps,
	approvals,
	ranOn,
}: {
	steps: ChatStep[];
	approvals: ChatApproval[];
	/** The connected computer the code ran on, said inside the folded line. */
	ranOn: string | null;
}) {
	const approvalByStep = new Map(
		approvals.map((approval) => [approval.stepId, approval] as const),
	);
	const merged = new Set<string>();
	// The ledger uses a second ID for the execution nested inside
	// an automatic request. Keep the request's row and its execution details.
	const steps = recordedSteps.flatMap((step, index) => {
		if (merged.has(step.stepId)) return [];
		const approval = approvalByStep.get(step.stepId);
		const decidedAt = approval?.decidedAt;
		if (!approval?.automatic || !decidedAt || !step.tool) return [step];
		const input = JSON.stringify(step.input);
		const outcome = recordedSteps
			.slice(index + 1)
			.find(
				(candidate) =>
					!approvalByStep.has(candidate.stepId) &&
					!merged.has(candidate.stepId) &&
					candidate.tool === step.tool &&
					candidate.startedAt >= decidedAt &&
					(!step.finishedAt ||
						(candidate.finishedAt &&
							candidate.finishedAt <= step.finishedAt)) &&
					JSON.stringify(candidate.input) === input,
			);
		if (!outcome) return [step];
		merged.add(outcome.stepId);
		return [{ ...outcome, stepId: step.stepId, startedAt: step.startedAt }];
	});
	const refused = (step: ChatStep) => {
		const recorded = step.detail ?? step.error;
		return (
			recorded?.startsWith("Approval required") ||
			recorded?.includes("approval_pending")
		);
	};
	const held = (step: ChatStep) =>
		approvals.find((approval) => approval.stepId === step.stepId) ??
		(refused(step) ? approvals.at(-1) : undefined);
	const live = steps.some((step) => step.status === "running");
	const errored = (step: ChatStep) =>
		!held(step) && !refused(step) && step.status === "error";
	// A step that went wrong and was followed by one that worked is a retry,
	// not a failed reply: only an unrecovered last step or a failed change is.
	const failed =
		steps.some((step) => held(step)?.execution?.status === "failed") ||
		(steps.length > 0 && errored(steps.at(-1)!));
	const retried = failed ? 0 : steps.filter(errored).length;
	const approval = approvals.at(-1);
	const summary = live
		? (steps.findLast((step) => step.status === "running")?.label ?? "Working")
		: stepsSummary(steps, failed, approval?.title);
	return (
		<Collapsible className="workspace-chat-activity" data-live={live}>
			<CollapsibleTrigger className="workspace-chat-activity-summary">
				<span className="truncate">{summary}</span>
				<CaretRight aria-hidden className="workspace-chat-caret" />
				{failed ? (
					<Badge variant="secondary">Failed</Badge>
				) : approval ? (
					<Badge variant={approvalBadge(approval)}>
						{approvalStatus(approval)}
					</Badge>
				) : retried > 0 ? (
					<Badge variant="secondary">{retried} retried</Badge>
				) : null}
			</CollapsibleTrigger>
			<CollapsibleContent>
				{ranOn ? (
					<Text
						role="caption"
						tone="secondary"
						className="workspace-chat-ran-on"
					>
						Ran on {ranOn}
					</Text>
				) : null}
				<ol className="workspace-chat-steps">
					{steps.map((step) => {
						const Icon = STEP_ICON[step.kind] ?? Wrench;
						const approval = held(step);
						const approvalLabel = approval
							? approvalStatus(approval)
							: refused(step)
								? "Waiting for approval"
								: null;
						const row = (
							<div
								className="workspace-chat-step"
								data-status={approvalLabel ?? step.status}
								data-testid="workspace-chat-step"
							>
								<Icon aria-hidden />
								{stepHasDetail(step) ? (
									<CollapsibleTrigger className="workspace-chat-step-toggle">
										<span className="truncate">{step.label}</span>
									</CollapsibleTrigger>
								) : (
									<span className="truncate">{step.label}</span>
								)}
								{approvalLabel ? (
									<Badge
										variant={approval ? approvalBadge(approval) : "warning"}
									>
										{approvalLabel}
									</Badge>
								) : null}
								{!approvalLabel && step.status === "ok" && step.summary ? (
									<Text as="span" role="caption" tone="secondary">
										{step.summary}
									</Text>
								) : null}
								{!approvalLabel && step.status === "error" ? (
									<Text as="span" role="caption" tone="secondary">
										Didn't work
									</Text>
								) : null}
								{approval?.execution?.status === "applied" ||
								(!approval && step.status === "ok") ? (
									<CheckCircle aria-hidden className="workspace-chat-step-ok" />
								) : null}
							</div>
						);
						return (
							<li key={step.stepId}>
								{stepHasDetail(step) ? (
									<Collapsible>
										{row}
										<CollapsibleContent>
											<StepDetail step={step} />
										</CollapsibleContent>
									</Collapsible>
								) : (
									row
								)}
							</li>
						);
					})}
				</ol>
			</CollapsibleContent>
		</Collapsible>
	);
}

function objectValue(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function blockPreview(value: unknown): string {
	const block = objectValue(value);
	if (!block) return "";
	if (typeof block.text === "string") return block.text;
	if (Array.isArray(block.items))
		return block.items
			.map((item) =>
				typeof item === "string" ? item : objectValue(item)?.text,
			)
			.filter((item) => typeof item === "string")
			.join("\n");
	if (Array.isArray(block.rows))
		return [block.headers, ...block.rows]
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n");
	return "";
}

function approvalPreview(input: Record<string, unknown> | null): string {
	if (!input) return "";
	if (
		typeof input.requestId === "string" &&
		typeof input.expectedRequestVersion === "number" &&
		typeof input.body === "string"
	)
		return input.body;
	if (Array.isArray(input.cells))
		return `Edit cells at row ${Number(input.startRow ?? 0) + 1}, column ${Number(input.startColumn ?? 0) + 1}:\n${input.cells
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")}`.slice(0, 2_000);
	if (Array.isArray(input.ops)) {
		const hidden = input.ops.length - 6;
		const shown = input.ops
			.slice(0, 6)
			.map((value) => {
				const operation = objectValue(value);
				if (!operation) return "";
				if (operation.op === "move")
					return `Move slide ${Number(operation.from) + 1} to position ${Number(operation.to) + 1}`;
				const position =
					typeof operation.index === "number"
						? ` at position ${operation.index + 1}`
						: "";
				const unit =
					operation.slide || input.kind === "presentation" ? "slide" : "block";
				const action =
					operation.op === "delete"
						? `Delete a ${unit}${position}`
						: operation.op === "insert"
							? `Insert a ${unit}${position}`
							: `Replace a ${unit}${position}`;
				const slide = objectValue(operation.slide);
				const text = slide
					? [
							slide.title,
							...(Array.isArray(slide.bullets) ? slide.bullets : []),
							slide.notes,
						]
							.filter((value) => typeof value === "string")
							.join("\n")
					: blockPreview(operation.block);
				return text ? `${action}: ${text}` : action;
			})
			.join("\n")
			.slice(0, 2_000);
		return hidden > 0
			? `${shown}\n… and ${hidden} more ${hidden === 1 ? "operation" : "operations"} not shown`
			: shown;
	}
	const content = objectValue(input.content);
	if (Array.isArray(content?.blocks))
		return content.blocks
			.map(blockPreview)
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.rows))
		return content.rows
			.slice(0, 6)
			.filter(Array.isArray)
			.map((row) => row.join(" · "))
			.join("\n")
			.slice(0, 2_000);
	if (Array.isArray(content?.slides))
		return content.slides
			.slice(0, 6)
			.map((slide) => {
				const value = objectValue(slide);
				return typeof value?.title === "string" ? value.title : "";
			})
			.filter(Boolean)
			.join("\n")
			.slice(0, 2_000);
	// A new app: what it is for, the workspace files it may read, then the
	// files it starts with. An existing app asking to read files names them.
	const mayRead = Array.isArray(input.mayRead)
		? input.mayRead.filter((title) => typeof title === "string")
		: [];
	const reads = mayRead.length ? `May read: ${mayRead.join(", ")}` : "";
	const files = objectValue(input.files);
	if (files)
		return [
			typeof input.description === "string" ? input.description : "",
			reads,
			`Files: ${Object.keys(files).join(", ")}`,
		]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 2_000);
	if (reads) return reads.slice(0, 2_000);
	if (typeof input.description === "string")
		return input.description.slice(0, 2_000);
	return "";
}

/** `likeThis` also approves the same kind of action for the rest of that turn. */
type DecideApproval = (
	approvalId: string,
	decision: "approve" | "deny",
	options?: { likeThis?: boolean; alwaysAllow?: boolean },
) => void;

/** The decision and the action's recorded result remain separate. */
function ApprovalCard({
	approval,
	workspaceId,
	onDecide,
	approving,
	canAlwaysAllow,
}: {
	approval: ChatApproval;
	workspaceId: string;
	onDecide: DecideApproval;
	/** Approved together with the rest of its reply; the decision is on its way. */
	approving: boolean;
	canAlwaysAllow: boolean;
}) {
	const [own, setSent] = useState<"approve" | "deny" | null>(null);
	const sent = own ?? (approving ? "approve" : null);
	const decided = approval.decision ?? sent;
	const input = objectValue(approval.input);
	const target = approvalTarget(approval);
	const outputAction = typeof input?.outputId === "string" && target;
	const newTitle =
		outputAction &&
		/^renam(?:e|ing)\b/i.test(approval.title) &&
		typeof input?.title === "string"
			? input.title.trim()
			: null;
	const destinationId =
		outputAction &&
		/^mov(?:e|ing)\b/i.test(approval.title) &&
		typeof input?.workspaceId === "string"
			? input.workspaceId
			: null;
	const destination = useQuery({
		...workspaceDetailQueryOptions(destinationId ?? ""),
		enabled: destinationId !== null,
		staleTime: 60_000,
	});
	const action = approvalAction(approval);
	const appEdit = appEditRequestFrom(approval.input);
	const preview = appEdit ? "" : approvalPreview(input);
	const failed = approval.execution?.status === "failed";
	const subject = approvalSubject(approval);
	const page = webPageRequest(approval);
	const open = !approval.decision && !approval.execution;
	const applied = approval.execution?.status === "applied";
	return (
		<ChatCard
			attention={open && !sent}
			id={`approval-${approval.approvalId}`}
			data-decision={approval.decision ?? (sent ? "pending" : "open")}
			data-testid="workspace-chat-approval"
			icon={<ShieldCheck />}
			title={approvalTitle(approval)}
			status={
				<Badge
					variant={approvalBadge(approval)}
					data-testid="workspace-chat-approval-status"
				>
					{open && sent ? "Recording your decision…" : approvalStatus(approval)}
				</Badge>
			}
			actions={
				open ? (
					<>
						{canAlwaysAllow ? (
							<Button
								disabled={decided !== null}
								onClick={() => {
									onDecide(approval.approvalId, "approve", {
										alwaysAllow: true,
									});
								}}
								size="sm"
								title="Allow this command and its options on your computer in this workspace. Commands use each chat’s working folder. Manage rules in chat settings."
								variant="ghost"
							>
								Always allow
							</Button>
						) : null}
						{approval.approveAllInTurn ? (
							<Button
								aria-label={`Approve ${subject} and all like it in this turn`}
								disabled={decided !== null}
								onClick={() => {
									setSent("approve");
									onDecide(approval.approvalId, "approve", { likeThis: true });
								}}
								size="sm"
								title="Also approves the same kind of action for the rest of this reply. The next message asks again."
								variant="ghost"
							>
								Approve all like this in this turn
							</Button>
						) : null}
						<Button
							aria-label={`${appEdit ? "Reject" : "Deny"} ${subject}`}
							disabled={decided !== null}
							onClick={() => {
								setSent("deny");
								onDecide(approval.approvalId, "deny");
							}}
							size="sm"
							variant="outline"
						>
							{appEdit ? "Reject" : "Deny"}
						</Button>
						<Button
							aria-label={`${appEdit ? "Accept" : "Approve"} ${subject}`}
							disabled={decided !== null}
							onClick={() => {
								setSent("approve");
								onDecide(approval.approvalId, "approve");
							}}
							size="sm"
						>
							{sent === "approve"
								? appEdit
									? "Accepting…"
									: "Approving…"
								: appEdit
									? "Accept"
									: "Approve"}
						</Button>
					</>
				) : applied && approval.execution?.output && !appEdit ? (
					<OpenChangedFile
						outputId={approval.execution.output.outputId}
						title={target}
					/>
				) : applied && approval.execution?.app ? (
					<OpenCreatedApp
						workspaceId={workspaceId}
						appId={approval.execution.app.appId}
						name={approval.execution.app.name}
					/>
				) : null
			}
		>
			{page ? (
				<Text
					role="body"
					className="workspace-chat-approval-url"
					data-testid="workspace-chat-approval-url"
				>
					{page.url}
				</Text>
			) : null}
			{action ? (
				<Text
					role="body"
					className="workspace-chat-approval-target"
					data-testid="workspace-chat-approval-action"
				>
					<strong>{action.text}</strong>
					{action.code ? (
						<>
							{" "}
							<CodeInline>{action.code}</CodeInline>
						</>
					) : null}
				</Text>
			) : target ? (
				<Text
					as="strong"
					role="body"
					className="workspace-chat-approval-target"
				>
					{target}
					{newTitle ? ` → ${newTitle}` : null}
					{destinationId
						? ` → ${destination.data?.workspace.name || "Destination workspace"}`
						: null}
				</Text>
			) : null}
			<Text role="body" tone="secondary">
				{failed
					? "The workspace could not apply this action. See Technical details for the recorded error."
					: applied
						? page
							? "The agent read this page."
							: "The workspace applied this change."
						: approval.decision === "deny"
							? "The action was denied."
							: approval.automatic
								? "Applying…"
								: approval.decision === "approve"
									? "Your approval was recorded. The action's result has not been recorded."
									: page
										? `The agent wants to read this page. If you approve, it can read pages on ${page.site} for the rest of this conversation.`
										: action
											? "This happens only if you approve it."
											: "Review the proposed change, then approve or deny it."}
			</Text>
			{appEdit ? (
				<div className="workspace-chat-approval-preview">
					<AppEditDiff workspaceId={workspaceId} edit={appEdit} />
					{applied ? (
						<AppEditUndo workspaceId={workspaceId} edit={appEdit} />
					) : null}
				</div>
			) : null}
			{preview ? (
				<div className="workspace-chat-approval-preview">
					<Text role="caption" tone="secondary">
						Preview · full request in Technical details
					</Text>
					<pre>{preview}</pre>
				</div>
			) : null}
			<Collapsible className="workspace-chat-approval-details">
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<Text role="caption" tone="secondary">
						Reason: {approval.reason}
					</Text>
					{approval.policy ? (
						<Text role="caption" tone="mono-secondary">
							Policy: {approval.policy}
						</Text>
					) : null}
					{approval.decidedBy ? (
						<Text role="caption" tone="mono-secondary">
							Decision by: {approval.decidedBy}
						</Text>
					) : null}
					{approval.execution?.error ? (
						<Text role="caption" tone="error">
							Error: {approval.execution.error}
						</Text>
					) : null}
					{approval.input !== undefined ? (
						<pre>{JSON.stringify(approval.input, null, 2)}</pre>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</ChatCard>
	);
}

function composerPromptHistory(
	state: WorkspaceChatState,
	conversationId: string | null,
) {
	const prompts = state.turns
		.filter((turn) => turn.conversationId === conversationId)
		.flatMap((turn) => [
			...(turn.runReport || turn.handedFrom
				? []
				: [{ ...turn, id: turn.turnId, at: turn.startedAt }]),
			...(turn.added ?? []).map((message) => ({
				...message,
				id: message.messageId,
			})),
		]);
	if (state.conversationId === conversationId) {
		for (const message of state.queued)
			prompts.push({ ...message, id: message.messageId });
	}
	const entries: { id: string; text: string }[] = [];
	for (const prompt of prompts.sort(
		(a, b) => Date.parse(a.at) - Date.parse(b.at),
	)) {
		if (
			prompt.authorKind !== "person" ||
			(prompt.authorId !== "" && prompt.authorId !== state.viewerId)
		)
			continue;
		const text = prompt.text.trim();
		if (!text) continue;
		if (entries.at(-1)?.text === text) entries.pop();
		entries.push({ id: prompt.id, text });
	}
	return entries;
}

// sessionStorage holds the attachment references, with local preview files
// retained in memory for the lifetime of the page.
const attachmentDrafts = new Map<string, WorkspaceChatComposerFile[]>();

function readDraftAttachments(key: string): WorkspaceChatComposerFile[] {
	const cached = attachmentDrafts.get(key) ?? [];
	try {
		const stored = sessionStorage.getItem(key);
		if (!stored) return [];
		const files = JSON.parse(stored) as WorkspaceChatComposerFile[];
		if (!Array.isArray(files)) return [];
		return files.map(
			(file) => cached.find((item) => item.outputId === file.outputId) ?? file,
		);
	} catch {
		return cached;
	}
}

function writeDraftAttachments(
	key: string,
	files: WorkspaceChatComposerFile[],
) {
	if (files.length) attachmentDrafts.set(key, files);
	else attachmentDrafts.delete(key);
	try {
		if (files.length) {
			sessionStorage.setItem(
				key,
				JSON.stringify(
					files.map(({ outputId, title, mimeType, chatOnly }) => ({
						outputId,
						title,
						mimeType,
						chatOnly,
					})),
				),
			);
		} else sessionStorage.removeItem(key);
	} catch {
		// The draft remains available in this page's memory.
	}
}

function draftAttachmentKey(
	workspaceId: string,
	conversationId: string | null,
) {
	return `tedix.workspace-chat.attachments.${JSON.stringify([workspaceId, conversationId])}`;
}

function mergeComposerFiles(files: WorkspaceChatComposerFile[]) {
	const byId = new Map<string, WorkspaceChatComposerFile>();
	for (const file of files) byId.set(file.outputId, file);
	return [...byId.values()].slice(0, CHAT_FILE_LIMIT);
}

function Composer({
	client,
	draftConversationId,
	newDraftScope,
	state,
	workspaceId,
	onBrowseResources,
	pinnedTediId,
	slot,
	placeholder = "Ask this workspace…",
	label = "Message the workspace",
	onSend,
	disabledReason,
	autoFocus,
	busy,
	onStop,
	modelControl,
	usage,
	fillRef,
}: {
	/** Takes a starter prompt's text into the message box. */
	fillRef?: { current: ((text: string, append?: boolean) => boolean) | null };
	/** The tedi that answers every message; the composer then offers no choice. */
	pinnedTediId: string | null;
	slot?: WorkspaceChatProps["composerSlot"];
	newDraftScope?: string;
	placeholder?: string;
	/** What the message box is called for screen readers. */
	label?: string;
	/** This conversation's usage ring, beside the model control. */
	usage?: ReactNode;
	workspaceId: string;
	onBrowseResources?: () => void;
	/** `answerer` is a tedi id, the workspace agent, or absent for the default. */
	onSend: (
		text: string,
		attachments?: WorkspaceChatAttachmentInput[],
		answerer?: string,
		files?: PendingChatFile[],
		focus?: WorkspaceChatFocus,
	) => string | undefined;
	state: WorkspaceChatState;
	client: WorkspaceChatClient | null;
	draftConversationId: string | null;
	disabledReason: string | null;
	autoFocus: boolean;
	busy: boolean;
	/** Stops the running turn; `null` when nothing is running. */
	onStop: (() => void) | null;
	modelControl: ReactNode;
}) {
	const localAiRoute = localWorkersAiRouteLabel();
	const appSelection = useWorkspaceChatFocus();
	const attachmentPicker = useRef<HTMLInputElement>(null);
	type Submission = {
		text: string;
		files: WorkspaceChatComposerFile[];
		answerer?: string;
		focus?: WorkspaceChatFocus;
	};
	const waitingToSend = useRef<Submission[]>([]);
	const [submitted, setSubmitted] = useState<
		| (Submission & {
				id: string;
				conversationId: string | null;
		  })
		| null
	>(null);
	// An unsent message survives a reload and a switch to another conversation.
	const textScope =
		draftConversationId === null ? (newDraftScope ?? workspaceId) : workspaceId;
	const [draft, setDraftText] = useState(() =>
		readWorkspaceChatDraft(textScope, draftConversationId),
	);
	const historyPosition = useRef<{ id: string; text: string } | null>(null);
	const historyCaret = useRef<number | null>(null);
	const [pickedTediId, setPickedTediId] = useState<string | null>(null);
	const composerQueryClient = useQueryClient();
	const [raisingMode, setRaisingMode] = useState(false);
	const conversationId = state.conversationId;
	// Picking a mode above the workspace's limit raises the limit first; the
	// server refuses it for someone who may not change the workspace.
	const raiseApprovalMode = (mode: ApprovalMode) => {
		if (!client || !conversationId) return;
		setRaisingMode(true);
		void osApi.osWorkspaces.workspaces
			.setAgentAccess({ workspaceId, highestApprovalMode: mode })
			.then(() => {
				client.setApprovalMode(conversationId, mode);
				void composerQueryClient.invalidateQueries({
					queryKey: osQueryKeys.workspaces(),
				});
			})
			.catch((error: unknown) =>
				toast.error(
					errorMessage(error, "This workspace's approval limit wasn't changed"),
				),
			)
			.finally(() => setRaisingMode(false));
	};
	const tedis = useQuery({
		...tediRosterQueryOptions(100, { status: "active" }),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const workspaceDetail = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const defaultTediId = workspaceDetail.data?.workspace.defaultTediId ?? null;
	const listed = tedis.data?.data ?? [];
	// The roster is one page; a default tedi outside it is read by its id, so
	// the picker names the tedi that actually answers.
	const defaultTediRead = useQuery({
		...tediDetailQueryOptions(defaultTediId ?? ""),
		enabled:
			defaultTediId !== null &&
			tedis.isSuccess &&
			!listed.some((tedi) => tedi.id === defaultTediId),
		staleTime: 60_000,
	});
	const roster =
		defaultTediRead.data && !listed.some((tedi) => tedi.id === defaultTediId)
			? [...listed, defaultTediRead.data]
			: listed;
	// A personal tedi's owner is recorded under the sign-in id, the one the
	// presence read returns, never the account profile's id.
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled:
			disabledReason === null &&
			roster.some((tedi) => tedi.scope === "personal"),
	});
	const ownerId = presence.data?.userId;
	const recipients = roster
		.filter((tedi) => mayPickWorkspaceTedi(tedi, ownerId))
		.map((tedi) => ({ id: tedi.id, name: tedi.displayName ?? tedi.name }));
	// Answers when nobody is picked; offered only when this person may pick it.
	const defaultTedi = recipients.find((tedi) => tedi.id === defaultTediId);
	const savedRecipient = state.conversations.find(
		(row) => row.id === draftConversationId,
	)?.tediId;
	const displayedTediId =
		pickedTediId ??
		(savedRecipient === undefined ? defaultTediId : savedRecipient);
	const pickedTedi = recipients.find((tedi) => tedi.id === displayedTediId);
	const tediLabel = (tedi: { id: string; name: string }) =>
		tedi.id === defaultTedi?.id
			? `${tedi.name} (workspace default)`
			: tedi.name;
	const [selection, setSelection] = useState<{
		draft: string;
		caret: number | null;
	}>({
		draft: "",
		caret: 0,
	});
	const [commandDismissed, setCommandDismissed] = useState(false);
	const [commandIndex, setCommandIndex] = useState(-1);
	const [composerScrollTop, setComposerScrollTop] = useState(0);
	const setDraft = (next: string | ((text: string) => string)) =>
		setDraftText((text) => {
			const value = typeof next === "function" ? next(text) : next;
			writeWorkspaceChatDraft(textScope, draftConversationId, value);
			return value;
		});
	const attachmentKey = draftAttachmentKey(workspaceId, draftConversationId);
	const [selected, setSelectedFiles] = useState(() =>
		readDraftAttachments(attachmentKey),
	);
	const setSelected = (
		update: (files: WorkspaceChatComposerFile[]) => WorkspaceChatComposerFile[],
	) => {
		const files = update(readDraftAttachments(attachmentKey));
		writeDraftAttachments(attachmentKey, files);
		setSelectedFiles(files);
	};
	// New uploads join files picked from the workspace in the current draft.
	const uploads = useWorkspaceChatUploads({
		workspaceId,
		attachedCount: selected.length,
		onAttached: (file) =>
			setSelected((files) =>
				files.some((item) => item.outputId === file.outputId) ||
				files.length >= CHAT_FILE_LIMIT
					? files
					: [...files, file],
			),
	});
	useWorkspaceChatFileDrop(
		disabledReason === null
			? { onFiles: uploads.addFiles, full: uploads.full }
			: null,
	);
	const previousDraft = useRef({ workspaceId, draftConversationId, textScope });
	useLayoutEffect(() => {
		const previous = previousDraft.current;
		previousDraft.current = { workspaceId, draftConversationId, textScope };
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === draftConversationId &&
			previous.textScope === textScope
		)
			return;
		historyPosition.current = null;
		historyCaret.current = null;
		// A new conversation gets its id with the first message. That is the
		// same conversation, so what is typed and attached stays.
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === null &&
			submitted?.conversationId === null &&
			client?.getConversationId() === draftConversationId
		) {
			const previousKey = draftAttachmentKey(workspaceId, null);
			const files = readDraftAttachments(previousKey);
			writeDraftAttachments(previousKey, []);
			writeDraftAttachments(attachmentKey, files);
			writeWorkspaceChatDraft(previous.textScope, null, "");
			setDraftText((text) => {
				writeWorkspaceChatDraft(textScope, draftConversationId, text);
				return text;
			});
			return;
		}
		if (waitingToSend.current.length) {
			const {
				workspaceId: previousWorkspace,
				draftConversationId: previousConversation,
			} = previous;
			const previousKey = draftAttachmentKey(
				previousWorkspace,
				previousConversation,
			);
			const waiting = waitingToSend.current.splice(0);
			writeWorkspaceChatDraft(
				previous.textScope,
				previousConversation,
				[
					...waiting.map(({ text }) => text),
					readWorkspaceChatDraft(previous.textScope, previousConversation),
				]
					.filter(Boolean)
					.join("\n\n"),
			);
			writeDraftAttachments(
				previousKey,
				mergeComposerFiles([
					...waiting.flatMap(({ files }) => files),
					...readDraftAttachments(previousKey),
				]),
			);
		}
		setSelectedFiles(readDraftAttachments(attachmentKey));
		setPickedTediId(null);
		uploads.clear();
		setDraftText(readWorkspaceChatDraft(textScope, draftConversationId));
		setSubmitted(null);
	}, [
		attachmentKey,
		client,
		draftConversationId,
		submitted,
		textScope,
		workspaceId,
	]);
	useEffect(() => setSubmitted(null), [client]);
	// Stop hands back what the agent had not read: it goes ahead of the draft.
	const returnedMessages = useReturnedMessages(state.returned, (messages) => {
		const text = messages.map((message) => message.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) =>
			[
				...files,
				...messages
					.flatMap((message) => message.attachments ?? [])
					.filter(
						(file) => !files.some((item) => item.outputId === file.outputId),
					)
					.map(({ outputId, title, chatOnly }) => ({
						outputId,
						title,
						...(chatOnly ? { chatOnly } : {}),
					})),
			].slice(0, 5),
		);
	});
	const workingTurnId = activeTurn(state)?.turnId ?? null;
	const textarea = useRef<HTMLTextAreaElement | null>(null);
	useLayoutEffect(() => {
		const caret = historyCaret.current;
		if (caret === null) return;
		historyCaret.current = null;
		textarea.current?.setSelectionRange(caret, caret);
	});
	const canFocus = autoFocus && disabledReason === null;
	useEffect(() => {
		if (!canFocus) return;
		const previousFocus = document.activeElement;
		const frame = requestAnimationFrame(() => {
			// A control the person reached after opening the chat keeps focus.
			if (
				document.activeElement !== previousFocus &&
				document.activeElement !== document.body
			)
				return;
			textarea.current?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [canFocus, draftConversationId, workspaceId]);
	useEffect(() => {
		if (!fillRef) return;
		fillRef.current = (text, append) => {
			const input = textarea.current;
			if (!input || input.disabled || input.hidden) return false;
			historyPosition.current = null;
			setCommandDismissed(false);
			setDraft(append ? (current) => current + text : text);
			input.focus({ preventScroll: true });
			return true;
		};
		return () => {
			fillRef.current = null;
		};
	});
	const [canDictate] = useState(dictationSupported);
	const dictation = useComposerDictation((transcript) => {
		setDraft((text) => appendVoiceTranscript(text, transcript));
		textarea.current?.focus();
	});
	// Text another pane hands over (an app's errors) goes after what is
	// typed. It is not sent: the person reads it, changes it and sends it.
	useEffect(
		() =>
			receiveWorkspaceChatDrafts(workspaceId, (text) => {
				setDraftText((current) => {
					const value = current.trim() ? `${current}\n\n${text}` : text;
					writeWorkspaceChatDraft(textScope, draftConversationId, value);
					return value;
				});
				textarea.current?.focus();
			}),
		[workspaceId, draftConversationId, textScope],
	);
	const sendSubmission = (submission: Submission) => {
		const id = onSend(
			submission.text,
			submission.files.map(({ outputId, chatOnly }) => ({
				outputId,
				...(chatOnly ? { chatOnly } : {}),
			})),
			submission.answerer,
			submission.files,
			submission.focus,
		);
		if (!id) return false;
		returnedMessages.sent(id);
		setSubmitted({ ...submission, id, conversationId: draftConversationId });
		return true;
	};
	const restoreSubmissions = (submissions: Submission[]) => {
		const text = submissions.map((submission) => submission.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) =>
			mergeComposerFiles([
				...submissions.flatMap((submission) => submission.files),
				...files,
			]),
		);
	};
	useEffect(() => {
		if (!submitted) return;
		if (messageAccepted(state, submitted.id)) {
			setSubmitted(null);
			const next = waitingToSend.current.shift();
			if (next && !sendSubmission(next))
				restoreSubmissions([next, ...waitingToSend.current.splice(0)]);
		} else if (state.lastError?.clientTurnId === submitted.id) {
			setSubmitted(null);
			restoreSubmissions([submitted, ...waitingToSend.current.splice(0)]);
		}
	});

	const submit = (event?: FormEvent) => {
		event?.preventDefault();
		if (dictation.phase !== "idle") {
			if (dictation.phase === "recording") dictation.stop();
			return;
		}
		if (disabledReason || uploads.busy || !draft.trim()) return;
		const mentioned = mentionedPeople(
			draft,
			recipients.map(({ id, name }) => [id, name]),
		);
		const focus = appSelection.read();
		const submission: Submission = {
			text: draft,
			files: selected,
			...(focus ? { focus } : {}),
			answerer:
				mentioned.length === 1
					? mentioned[0]
					: pickedTediId === WORKSPACE_AGENT
						? WORKSPACE_AGENT
						: // Nobody picked: the store applies the workspace default.
							pickedTediId
							? pickedTedi?.id
							: undefined,
		};
		// In a new chat the first send also assigns the conversation id.
		if (submitted) waitingToSend.current.push(submission);
		else if (!sendSubmission(submission)) return;
		appSelection.clear?.(focus);
		historyPosition.current = null;
		setDraft("");
		setSelected(() => []);
		// A mouse click on Send moved focus to the button; keep typing here. On
		// a phone, drop the keyboard instead.
		if (window.matchMedia?.("(pointer: coarse)").matches)
			textarea.current?.blur();
		else textarea.current?.focus({ preventScroll: true });
	};
	const caret = selection.draft === draft ? selection.caret : draft.length;
	const command =
		caret !== null && disabledReason === null && dictation.phase === "idle"
			? workspaceChatCommand(draft, caret)
			: null;
	const skillTrigger = command?.kind === "skill" ? command.query : null;
	const commandListId = useId();
	// Archived skills and improvement copies are dropped on the server; a
	// large catalog otherwise fills the bounded page with skills the picker
	// never offers, and `/` shows nothing.
	const skillCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: SKILL_CATALOG_LIMIT,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled: skillTrigger !== null && !commandDismissed,
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const reachableSkills = useMemo(
		() => composerReachableSkills(skillCatalog.data?.entries ?? []),
		[skillCatalog.data],
	);
	const skillMatches = useMemo(
		() =>
			skillTrigger === null
				? []
				: filterComposerSkills(reachableSkills, skillTrigger),
		[reachableSkills, skillTrigger],
	);
	const mentionPeople = useChatMentionPeople(
		command?.kind === "mention" && !commandDismissed,
	);
	const mentionMatches =
		command?.kind === "mention"
			? chatMentionMatches(command.query, recipients, mentionPeople)
			: [];
	const commandItems =
		command?.kind === "mention"
			? mentionMatches.map((recipient) => ({
					id: `${recipient.kind}:${recipient.id}`,
					title:
						recipient.kind === "tedi" ? tediLabel(recipient) : recipient.name,
					detail: recipient.kind === "person" ? "Person" : "Tedi",
				}))
			: skillMatches.map((skill) => ({ ...skill, detail: skill.slug }));
	const commandLoading = command?.kind === "skill" && skillCatalog.isPending;
	const commandError = command?.kind === "skill" && skillCatalog.isError;
	const commandOpen =
		command !== null &&
		!commandDismissed &&
		(commandLoading || commandError || commandItems.length > 0);
	const activeCommandIndex = Math.min(
		command?.kind === "mention" ? Math.max(0, commandIndex) : commandIndex,
		commandItems.length - 1,
	);
	const skillPills = useMemo(() => {
		const titles = new Map(
			reachableSkills.map((skill) => [skill.slug, skill.title]),
		);
		return parseSkillReferences(draft).map((slug) => ({
			slug,
			title: titles.get(slug) ?? slug,
		}));
	}, [draft, reachableSkills]);
	const confirmCommand = (index: number) => {
		if (!command) return;
		if (command.kind === "mention") {
			const recipient = mentionMatches[index];
			if (!recipient) return;
			const { draft: nextDraft, caret: nextCaret } = insertChatMention(
				draft,
				command,
				recipient.name,
			);
			historyCaret.current = nextCaret;
			setSelection({ draft: nextDraft, caret: nextCaret });
			setDraft(nextDraft);
			if (recipient.kind === "tedi") setPickedTediId(recipient.id);
		} else {
			const before = draft.slice(0, command.start);
			const after = draft.slice(command.end);
			const skill = skillMatches[index];
			if (!skill) return;
			setDraft(insertSkillReference(before + after, skill.slug));
		}
		setCommandDismissed(true);
		setCommandIndex(-1);
		textarea.current?.focus();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (commandOpen && !isImeComposing(event)) {
			const forward =
				event.key === "ArrowDown" ||
				(command.kind === "mention" && event.key === "ArrowRight");
			const backward =
				event.key === "ArrowUp" ||
				(command.kind === "mention" && event.key === "ArrowLeft");
			if (
				commandItems.length > 0 &&
				(forward || backward) &&
				!event.shiftKey &&
				!event.altKey &&
				!event.ctrlKey &&
				!event.metaKey
			) {
				event.preventDefault();
				const next = activeCommandIndex + (forward ? 1 : -1);
				setCommandIndex(
					next < 0 ? commandItems.length - 1 : next % commandItems.length,
				);
				return;
			}
			// Slash text still sends on Enter until a skill is highlighted.
			if (
				!event.shiftKey &&
				activeCommandIndex >= 0 &&
				(event.key === "Enter" ||
					(event.key === "Tab" && command.kind === "mention"))
			) {
				event.preventDefault();
				confirmCommand(activeCommandIndex);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setCommandDismissed(true);
				return;
			}
		}
		const backward = event.key === "ArrowUp";
		if (
			(backward || event.key === "ArrowDown") &&
			!commandOpen &&
			!event.shiftKey &&
			!event.altKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			!isImeComposing(event) &&
			!selected.length &&
			!uploads.busy
		) {
			const edge = backward ? 0 : draft.length;
			const { selectionStart, selectionEnd } = event.currentTarget;
			if (selectionStart === edge && selectionEnd === edge) {
				const recalled = historyPosition.current;
				if (draft === "" || recalled?.text === draft) {
					const entries = composerPromptHistory(state, draftConversationId);
					let active = -1;
					if (recalled?.text === draft) {
						active = entries.findIndex(({ id }) => id === recalled.id);
						if (active < 0)
							active = entries.findLastIndex(({ text }) => text === draft);
					}
					const entry = backward
						? entries[draft === "" ? entries.length - 1 : active - 1]
						: entries[active + 1];
					if ((backward && entry) || (!backward && active >= 0)) {
						const text = entry?.text ?? "";
						event.preventDefault();
						historyPosition.current = entry ?? null;
						historyCaret.current = backward ? 0 : text.length;
						setDraft(text);
						return;
					}
				}
			}
		}
		if (
			event.key === "Enter" &&
			!event.shiftKey &&
			!isImeComposing(event) &&
			!enterAddsLine(event)
		) {
			event.preventDefault();
			// A held key repeats Enter; only the first press sends.
			if (!event.repeat) submit();
		}
	};
	return (
		<form className="workspace-chat-composer" onSubmit={submit}>
			<div className="workspace-chat-composer-card">
				{commandOpen && textarea.current && caret !== null ? (
					<WorkspaceChatCommandMenu
						activeIndex={activeCommandIndex}
						input={textarea.current}
						caret={caret}
						draft={draft}
						scrollTop={composerScrollTop}
						kind={command.kind}
						error={commandError}
						listId={commandListId}
						loading={commandLoading}
						onDismiss={() => setCommandDismissed(true)}
						onRetry={() => void skillCatalog.refetch()}
						onHighlight={setCommandIndex}
						onSelect={confirmCommand}
						items={commandItems}
					/>
				) : null}
				<ChatSkillPills
					skills={skillPills}
					onRemove={(slug) => {
						setDraft(removeSkillReference(draft, slug));
						textarea.current?.focus();
					}}
				/>
				<WorkspaceChatFocusChip
					focus={disabledReason ? null : appSelection.focus}
					onRemove={() => {
						appSelection.clear?.(appSelection.focus);
						textarea.current?.focus();
					}}
				/>
				<WorkspaceChatComposerFiles
					workspaceId={workspaceId}
					files={selected}
					uploads={uploads.uploads}
					notice={uploads.notice}
					onRemove={(outputId) =>
						setSelected((files) =>
							files.filter((item) => item.outputId !== outputId),
						)
					}
					onRemoveUpload={uploads.remove}
				/>
				{dictation.error ? (
					<Alert variant="destructive">
						<WarningCircle aria-hidden />
						<AlertDescription>{dictation.error}</AlertDescription>
					</Alert>
				) : null}
				{dictation.phase !== "idle" ? (
					<DictationCapture dictation={dictation} className="px-0" />
				) : null}
				<Textarea
					data-workspace-chat-input=""
					aria-label={label}
					aria-autocomplete="list"
					aria-controls={
						commandOpen && commandItems.length ? commandListId : undefined
					}
					aria-activedescendant={
						commandOpen && activeCommandIndex >= 0
							? `${commandListId}-option-${activeCommandIndex}`
							: undefined
					}
					className="workspace-chat-composer-input"
					disabled={disabledReason !== null}
					onChange={(event) => {
						historyPosition.current = null;
						const input = event.currentTarget;
						setSelection({ draft: input.value, caret: input.selectionStart });
						setCommandDismissed(false);
						setCommandIndex(-1);
						setDraft(input.value);
					}}
					onSelect={(event) => {
						const input = event.currentTarget;
						const next =
							input.selectionStart === input.selectionEnd
								? input.selectionStart
								: null;
						if (next === caret && input.value === draft) return;
						setSelection({ draft: input.value, caret: next });
						setCommandDismissed(false);
						setCommandIndex(-1);
					}}
					onBlur={(event) => {
						if (
							!(event.relatedTarget instanceof Element) ||
							!event.relatedTarget.closest("[data-workspace-chat-command-menu]")
						)
							setCommandDismissed(true);
					}}
					onKeyDown={onKeyDown}
					onScroll={(event) =>
						setComposerScrollTop(event.currentTarget.scrollTop)
					}
					onPaste={(event) => {
						const files = pastedFiles(event);
						if (files.length === 0) return;
						event.preventDefault();
						uploads.addFiles(files);
					}}
					placeholder={
						disabledReason ??
						(busy ? "Add to what the agent is working on…" : placeholder)
					}
					ref={textarea}
					rows={1}
					value={draft}
					hidden={dictation.phase !== "idle"}
				/>
				<div className="workspace-chat-composer-row">
					{onBrowseResources ? (
						<WorkspaceChatResources
							workspaceId={workspaceId}
							onBrowseResources={onBrowseResources}
							messageBox={textarea}
							selectedIds={selected.map((file) => file.outputId)}
							onUploadFiles={uploads.addFiles}
							onSelect={(file) =>
								setSelected((files) =>
									files.some((item) => item.outputId === file.outputId) ||
									files.length >= 5
										? files
										: [...files, file],
								)
							}
						/>
					) : (
						<>
							<input
								ref={attachmentPicker}
								type="file"
								multiple
								hidden
								disabled={disabledReason !== null}
								onChange={(event) => {
									const files = Array.from(event.currentTarget.files ?? []);
									event.currentTarget.value = "";
									uploads.addFiles(files);
								}}
							/>
							<WithTooltip label="Attach files">
								<Button
									aria-label="Attach files"
									className="text-kumo-subtle"
									disabled={disabledReason !== null}
									onClick={() => attachmentPicker.current?.click()}
									size="icon-sm"
									type="button"
									variant="ghost"
								>
									<Paperclip aria-hidden size={16} />
								</Button>
							</WithTooltip>
						</>
					)}
					<div className="workspace-chat-meta">
						{slot?.(
							!submitted &&
								draftConversationId === null &&
								!uploads.busy &&
								selected.length === 0 &&
								dictation.phase === "idle",
						)}
						{localAiRoute ? (
							<span
								className="type-tedix-caption text-kumo-subtle"
								title="Model requests are billed to your Cloudflare account"
							>
								{localAiRoute}
							</span>
						) : null}
						{modelControl ||
						(disabledReason === null &&
							(state.approvalMode ||
								(!pinnedTediId && recipients.length > 0))) ? (
							<PopoverRoot>
								<Tooltip>
									<TooltipTrigger
										render={
											<PopoverTrigger
												render={
													<Button
														aria-label="Chat settings"
														className="text-kumo-subtle"
														size="icon-sm"
														type="button"
														variant="ghost"
													/>
												}
											/>
										}
									>
										<GearSix aria-hidden size={16} />
									</TooltipTrigger>
									<TooltipContent>Chat settings</TooltipContent>
								</Tooltip>
								<PopoverContent
									align="end"
									side="top"
									className="grid min-w-48 gap-2 p-3"
								>
									<PopoverTitle className="sr-only">Chat settings</PopoverTitle>
									{!pinnedTediId &&
									recipients.length > 0 &&
									disabledReason === null ? (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Agent
											</span>
											<Select
												value={pickedTedi?.id ?? ""}
												onValueChange={(id) =>
													setPickedTediId(id || WORKSPACE_AGENT)
												}
												disabled={client === null}
											>
												<SelectTrigger
													aria-label="Replying agent"
													className="workspace-chat-meta-button"
													size="sm"
												>
													<SelectValue>
														{pickedTedi ? pickedTedi.name : "Workspace agent"}
													</SelectValue>
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="">Workspace agent</SelectItem>
													{recipients.map((tedi) => (
														<SelectItem key={tedi.id} value={tedi.id}>
															{tediLabel(tedi)}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</>
									) : null}
									{conversationId &&
									state.approvalMode &&
									disabledReason === null ? (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Approval mode
											</span>
											<ApprovalModePicker
												state={state.approvalMode}
												onChange={(mode) =>
													client?.setApprovalMode(conversationId, mode)
												}
												onRaise={raiseApprovalMode}
												disabled={client === null || raisingMode}
											/>
										</>
									) : null}
									{state.commandRules.length > 0 && disabledReason === null ? (
										<Collapsible>
											<CollapsibleDefaultTrigger>
												Saved command rules
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<ul className="m-0 grid max-h-60 list-none gap-2 overflow-auto p-0">
													{state.commandRules.map(({ id, machine, input }) => (
														<li key={id} className="grid gap-1">
															<Text role="caption" tone="secondary">
																{sanitizeUntrustedText(machine)} ·{" "}
																{input.workspace || input.folder
																	? sanitizeUntrustedText(
																			input.workspace ?? input.folder ?? "",
																		)
																	: "Chat’s working folder"}
																{input.background ? " · Background" : ""}
																{input.timeoutSeconds
																	? ` · ${input.timeoutSeconds}s timeout`
																	: ""}
															</Text>
															<code className="whitespace-pre-wrap break-all">
																{sanitizeUntrustedText(input.command)}
															</code>
															<Button
																size="sm"
																variant="outline"
																className="justify-self-start"
																disabled={
																	!client?.removeCommandRule ||
																	client.getSnapshot().connection.phase !==
																		"open"
																}
																onClick={() => client?.removeCommandRule?.(id)}
															>
																Remove rule
															</Button>
														</li>
													))}
												</ul>
											</CollapsibleDefaultContent>
										</Collapsible>
									) : null}
									{modelControl && (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Model
											</span>
											{modelControl}
										</>
									)}
								</PopoverContent>
							</PopoverRoot>
						) : null}
						{usage}
					</div>
					<div className="workspace-chat-composer-actions">
						{canDictate &&
						dictation.phase === "idle" &&
						disabledReason === null ? (
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Start dictation"
											onClick={() =>
												void dictation.start().catch(() => undefined)
											}
											size="icon-sm"
											type="button"
											variant="ghost"
										/>
									}
								>
									<Microphone aria-hidden />
								</TooltipTrigger>
								<TooltipContent>Dictate a message</TooltipContent>
							</Tooltip>
						) : null}
						{/* While the agent works and nothing is typed, the Send slot is
						    Stop. Typing turns it back into Send, which steers the turn. */}
						{onStop &&
						!draft.trim() &&
						selected.length === 0 &&
						dictation.phase === "idle" ? (
							<ComposerStopButton
								runId={workingTurnId ?? "working"}
								onStop={() => {
									if (workingTurnId) returnedMessages.stopped(workingTurnId);
									onStop();
								}}
								tooltip="Stop. Messages the agent has not read come back here."
							/>
						) : (
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Send"
											disabled={
												disabledReason !== null || uploads.busy || !draft.trim()
											}
											size="icon-sm"
											type="submit"
										/>
									}
								>
									<PaperPlaneRight aria-hidden />
								</TooltipTrigger>
								<TooltipContent>
									{onStop
										? "Send to the agent while it works (Enter). It reads this at its next step."
										: "Send (Enter). Shift+Enter adds a line."}
								</TooltipContent>
							</Tooltip>
						)}
					</div>
				</div>
			</div>
		</form>
	);
}

const TOOL_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

/** A picture an app step returned. Only checked base64 pictures reach the chat. */
function ToolImage({ image }: { image: ChatToolImage }) {
	if (
		!TOOL_IMAGE_TYPES.has(image.mimeType) ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
	)
		return null;
	return (
		<img
			alt="Picture returned by an app"
			className="workspace-chat-image-preview workspace-chat-tool-image"
			data-testid="workspace-chat-tool-image"
			src={`data:${image.mimeType};base64,${image.data}`}
		/>
	);
}
