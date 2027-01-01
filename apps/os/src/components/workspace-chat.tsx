import { germanCopy } from "@/shared/os-copy-de";
import { ChatWithoutMemoryNote } from "./chat-without-memory";
import { useRefreshChatApprovals } from "@/lib/workspace-unread";
import { ChatSetting } from "./chat-message-box";
import { LocalFolderNote } from "@/components/local-folder";
import { ChatTopbar } from "./chat-topbar";
import { ChatDetails, ChatDetailsSheet } from "./chat-details";
import type { CarriedAnswer } from "@/lib/carried-answer";
import type { StartSideChat } from "./start-side-chat-button";
import {
	isLocalChatModelId,
	isOwnComputerModelId,
	isOwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import {
	LOCAL_MODEL_LIMITS,
	OWN_PLAN_LIMITS,
	ownComputerAnswers,
	ownComputerLimits,
	agentUnreadablePdfs,
	ownPlanMissedFiles,
} from "@/lib/own-computer-chat";
import { Link } from "@/components/kumo/link";
import {
	ownModelGoneText,
	runsOnOwnAi,
} from "@tedix/api-contract/schemas/model-fallback";
import { OWN_AI_LINK } from "@/lib/out-of-credits-links";
import { Text } from "@/components/kumo/text";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OwnPlanCheckedFiles } from "./own-plan-checked-files";
import { ChatUploadsContext } from "./chat-pdf-page-link";
import { ComposerQuestion } from "./chat-question";
import { CreditsLowNotice } from "./credits-low-notice";
import { refusedForCredits } from "@/lib/credit-stop-guidance";
import { isLocalSession } from "@/lib/local-inference";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import "./workspace-chat.css";
import { WarningCircle } from "@phosphor-icons/react";
import {
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useState,
	lazy,
	Suspense,
} from "react";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ApprovalTray } from "@/components/workspace-chat-approval-tray";
import { useChatHistoryActions } from "./use-chat-history-actions";
import { FollowUps, type FollowUpShortcuts } from "./workspace-chat-follow-ups";
import { ReadAloudBar } from "./workspace-chat-read-aloud";
import {
	WorkspaceChatDropZone,
	type WorkspaceChatComposerFile,
} from "@/components/workspace-chat-attach";
import { toast } from "@/components/kumo/toast";
import { Empty } from "@/components/kumo/empty";
import {
	BRING_BACK_LABEL,
	bringChatBack,
	useChatPoppedOut,
} from "@/lib/desktop-pop-out";
import {
	GuestRequests,
	GuestShareDialog,
} from "@/components/workspace-chat-guest-share";
import { useTediNames } from "@/lib/use-tedi-names";
import type { createWorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { appendTypedText } from "./composer-input-controls";
import { activeTurn } from "@/lib/workspace-chat-selectors";
import {
	ConversationList,
	type ConversationNotifications,
} from "@/components/workspace-chat-conversations";
import { VIEW_ONLY_CHAT_REASON } from "@/lib/workspace-view-only";
import { WORKSPACE_AGENT } from "./composer-recipients";
import type { FillComposer } from "./composer-input-controls";
import {
	Composer,
	type ComposerRouting,
	type RestoredMessage,
} from "./workspace-chat-composer";
import { WorkspaceChatHeader } from "./workspace-chat-header";
import { ChatBrowserPanelContext } from "./chat-reading-context";
import { requestWorkspaceCloudBrowser } from "@/lib/workspace-cloud-browser";
import { WorkspaceChatBrief } from "./workspace-chat-brief";
import { useRememberSeenReplies } from "./workspace-chat-return";
import {
	ReplacedModelNote,
	shortModelName,
	WorkspaceModelPicker,
} from "./workspace-chat-meta";
import { Thread, type Starter } from "./workspace-chat-thread";
import { ChatPinsContext } from "./workspace-chat-pins";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { useWorkspaceConversation } from "./use-workspace-conversation";
import { useWorkspaceConversationModel } from "./use-workspace-conversation-model";
import { useWorkspaceChatSend } from "./use-workspace-chat-send";
import { compareCostNote, useChatCompare } from "@/lib/chat-compare";
import { ChatCompare, ChatCompareNote } from "./workspace-chat-compare";
import { useWorkspaceChatPreview } from "./use-workspace-chat-preview";
import { useChatPanelItems } from "./use-chat-panel-items";

const WorkspaceChatDetails = lazy(async () => ({
	default: (await import("./workspace-chat-details")).WorkspaceChatDetails,
}));

const ChatTaskDialog = lazy(async () => ({
	default: (await import("./chat-task-dialog")).ChatTaskDialog,
}));
const ChatHandoffDialog = lazy(async () => ({
	default: (await import("./chat-handoff-dialog")).ChatHandoffDialog,
}));

const ChatMoveDialog = lazy(async () => ({
	default: (await import("@/components/chat-move-dialog")).ChatMoveDialog,
}));

export type WorkspaceChatProps = {
	workspaceId: string;
	/** `null` = a fresh conversation; the first turn creates it in the object. */
	conversationId: string | null;
	searchMessageId?: string;
	/** The conversation list replaces the thread. */
	listOpen: boolean;
	onOpenList: () => void;
	/**
	 * The open conversation was deleted and the chat left it. A host whose
	 * `onOpenList` toggles the list passes this; others get `onOpenList`.
	 */
	onLeftDeletedChat?: () => void;
	hideHeader?: boolean;
	onStartSideChat?: StartSideChat;
	/** Opens the side chat of the open conversation, or an empty new one. */
	onOpenSideChat?: () => void;
	/** Quotes an answer in a new private chat, as an unsent draft. */
	onCarryAnswer?: (answer: CarriedAnswer) => void;
	onSelectConversation: (conversationId: string | null) => void;
	/** The Brief action can carry the source recipient into the new draft. */
	onFreshChat?: () => void;
	/** The object assigned an id to this pane's first turn. */
	onConversationCreated?: (conversationId: string) => void;
	onDirectReadCreated?: (id: string) => void;
	/** Lets an adjacent control enqueue a message through this chat. */
	onSendMessageReady?: (send: (content: string) => void) => void;
	onBrowseResources?: () => void;
	stagedPreviewTarget?: HTMLElement | null;
	onStagedPreviewChange?: (close: (() => void) | null) => void;
	autoFocusComposer?: boolean;
	/** Unread chat rows per conversation id, for the badges in the list. */
	unreadByConversation?: ReadonlyMap<string, number>;
	firstUnread?: WorkspaceUnreadAnchor;
	chatApproval?: string;
	onDismissLinkedDetails?: () => void;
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
	composerSlot?: (canChooseWorkspace: boolean) => ComposerRouting;
	sideChatParentId?: string;
	/** A new chat's draft that is sent once, without a press on Send. */
	askOnOpen?: string;
	newDraftScope?: string;
	initialDraft?: string;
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
	searchMessageId,
	listOpen,
	onOpenList,
	onLeftDeletedChat = onOpenList,
	hideHeader = false,
	onStartSideChat,
	onOpenSideChat,
	onCarryAnswer,
	onSelectConversation,
	onFreshChat,
	onConversationCreated,
	onDirectReadCreated,
	onSendMessageReady,
	onBrowseResources,
	stagedPreviewTarget,
	onStagedPreviewChange,
	autoFocusComposer = false,
	unreadByConversation,
	firstUnread,
	chatApproval,
	onDismissLinkedDetails,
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
	sideChatParentId,
	askOnOpen,
	newDraftScope,
	initialDraft,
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
		remembered,
		notePost,
		running,
		waiting: allWaiting,
		connected,
		currentConversation,
		title,
		changeConversation,
		changeChatState,
		loadingConversations,
	} = useWorkspaceConversation({
		workspaceId,
		conversationId,
		createClient,
		viewOnly,
		onConversations,
		onConversationCreated,
		onSelectConversation,
		onLeftDeletedChat,
		onActivity,
	});
	const presentBrowser = useContext(ChatBrowserPanelContext);
	const lastPresentation = useRef<string | undefined>(undefined);
	const [recoveredPresentation, setRecoveredPresentation] = useState<{
		workspaceId: string;
		conversationId: string;
		revision: string;
	}>();
	const canPresentBrowser = Boolean(
		presentBrowser &&
		!viewOnly &&
		!listOpen &&
		(currentConversation?.tediId || tediId),
	);
	useEffect(() => {
		if (!canPresentBrowser || !conversationId || !connected || catchingUp)
			return;
		// Recover a presentation made before the chat subscribed or during a
		// reconnect. The authenticated status is enough; don't mint a view here.
		const abort = new AbortController();
		const chat = { workspaceId, conversationId };
		void requestWorkspaceCloudBrowser(chat, { type: "status" }, abort.signal)
			.then((status) => {
				if (
					!abort.signal.aborted &&
					(status.state === "tedi" || status.state === "person") &&
					status.presentationRevision
				)
					setRecoveredPresentation({
						...chat,
						revision: status.presentationRevision,
					});
			})
			.catch(() => {});
		return () => abort.abort();
	}, [canPresentBrowser, catchingUp, connected, conversationId, workspaceId]);
	useEffect(() => {
		if (!presentBrowser || !conversationId || listOpen || viewOnly) return;
		const revision =
			state.browserPresentation ??
			(recoveredPresentation?.workspaceId === workspaceId &&
			recoveredPresentation.conversationId === conversationId
				? recoveredPresentation.revision
				: undefined);
		if (
			revision &&
			lastPresentation.current !== revision &&
			presentBrowser({ workspaceId, conversationId }, revision)
		)
			lastPresentation.current = revision;
	}, [
		conversationId,
		listOpen,
		presentBrowser,
		recoveredPresentation,
		state.browserPresentation,
		viewOnly,
		workspaceId,
	]);
	// The chat beside a side chat already lists what other chats ask for.
	const waiting = sideChatParentId
		? allWaiting.filter((request) => request.conversationId === conversationId)
		: allWaiting;
	const { onPreview, preview } = useWorkspaceChatPreview({
		workspaceId,
		conversationId: state.conversationId,
		turns: state.turns,
		client,
		enabled: !viewOnly && !listOpen,
		ready: connection.phase === "open" && !catchingUp,
		target: stagedPreviewTarget,
		onPreviewChange: onStagedPreviewChange,
	});
	// Starter prompts replace the draft. Typing in the timeline appends to it.
	const chatPanel = useRef<HTMLDivElement>(null);
	const fillComposer = useRef<FillComposer | null>(null);
	const quoteInComposer = useRef<
		((text: string, comment?: string) => void) | null
	>(null);
	const restoreComposer = useRef<
		((messages: RestoredMessage[]) => void) | null
	>(null);
	const followUpShortcuts = useRef<FollowUpShortcuts>(null);
	const [waitingToSend, setWaitingToSend] = useState(0);
	const tediNames = useTediNames();
	const pinnedTediId = useWorkspaceAgent ? WORKSPACE_AGENT : tediId;

	// Tedi chats and private workspaces use the administrator's personal-chat default.
	const {
		shownModelId,
		goneModelId,
		replacedModelId,
		sentModelId,
		efforts,
		reasoningEffort,
		selectEffort,
		selectModel,
		extraModelIds,
		toggleModel,
		clearExtraModels,
	} = useWorkspaceConversationModel({
		// A message from the list starts a new chat, so the open chat's model,
		// such as a person's own plan, does not carry over.
		conversationId: listOpen ? null : conversationId,
		personChat: Boolean(tediId) || modelDefault === "personChat",
		sideChat: Boolean(sideChatParentId),
		state: listOpen
			? {
					conversationId: null,
					conversationModel: null,
					models: state.models,
					turns: [],
				}
			: state,
	});
	const modelGone = goneModelId ? ownModelGoneText(goneModelId) : null;
	const { chatOff, composerOff, send, sendNewConversation, continueTurn } =
		useWorkspaceChatSend({
			sideChatParentId,
			workspaceId,
			conversationId,
			turns: state.turns,
			client,
			notePost,
			viewOnly,
			loadingRecipient,
			pinnedTediId,
			sentModelId,
			modelGone,
			reasoningEffort,
			extraModelIds,
			onSentToEachModel: clearExtraModels,
			createClient,
			embedded,
			onSelectConversation,
			onSendMessageReady,
		});
	const history = useChatHistoryActions({
		client,
		restoreComposer,
		onSelectConversation,
	});
	const ownPlans = state.models.map(({ id }) => id).filter(isOwnPlanModelId);
	const chosenPlan = sentModelId ?? shownModelId;
	const missedFiles = (files: Parameters<typeof ownPlanMissedFiles>[0] = []) =>
		ownPlanMissedFiles(
			[
				...(listOpen
					? []
					: state.turns.flatMap(({ attachments }) => attachments ?? [])),
				...files,
			],
			isOwnPlanModelId(chosenPlan) ? [chosenPlan] : ownPlans,
		);
	const modelPicker = (
		<WorkspaceModelPicker
			offered={state.models}
			selectedId={shownModelId}
			onSelect={selectModel}
			extraIds={extraModelIds}
			onToggle={toggleModel}
			disabled={connection.phase !== "open"}
		/>
	);
	const shownModel = state.models.find(({ id }) => id === shownModelId);
	const usesOwnAi =
		shownModel !== undefined && runsOnOwnAi(shownModel.id, shownModel);
	useRefreshChatApprovals(conversationId, waiting.length);
	const modelHint = [
		shownModel && !isLocalSession()
			? usesOwnAi
				? "Runs on your own AI."
				: "Uses Tedix credits."
			: "",
		tediId && !isLocalSession()
			? "Only for this chat. The tedi does its tasks with the model on its own page."
			: "",
		state.models.some(({ id }) => isOwnComputerModelId(id))
			? `A model on your computer needs Tedix open and online there. ${ownPlans.length ? OWN_PLAN_LIMITS : LOCAL_MODEL_LIMITS}${ownPlans.length && state.models.some(({ id }) => isLocalChatModelId(id)) ? " Models in LM Studio and Ollama can’t see pictures." : ""}`
			: "",
	]
		.filter(Boolean)
		.join(" ");
	const modelControl = state.models.length ? (
		<ChatSetting label={germanCopy("Model", "Modell")} hint={modelHint}>
			{modelPicker}
		</ChatSetting>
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
	const [sharingChat, setSharingChat] = useState(false);
	const [handingOff, setHandingOff] = useState(false);
	const [savingTask, setSavingTask] = useState(false);
	const role = useOsOperationalContext().data?.authority.role;
	// Saving a skill and turning it on for the team stays with owners and admins.
	const canSaveTask = !viewOnly && (role === "owner" || role === "admin");
	const [detailsFor, setDetailsFor] = useState<string | null>(null);
	const poppedChat = conversationId
		? tediChatConversationId(workspaceId, conversationId)
		: null;
	const poppedOut = useChatPoppedOut(poppedChat);
	const fork =
		conversationId && client?.forkConversation && !viewOnly
			? () =>
					void client.forkConversation!(conversationId).then(
						onSelectConversation,
						(error: Error) => toast.error(error.message),
					)
			: undefined;
	const askInSideChat =
		conversationId && onStartSideChat && !viewOnly
			? (question: string) => onStartSideChat.start(question, { ask: true })
			: undefined;
	const composerProps = {
		disabledNotice: modelGone ? (
			<Alert
				variant="warning"
				role="status"
				data-own-model-gone
				title="Choose what answers this chat"
				description={
					<>
						{modelGone} Tedix did not switch to its own models.{" "}
						<Link href={OWN_AI_LINK.href} variant="prose">
							{OWN_AI_LINK.label}
						</Link>
					</>
				}
				action={modelPicker}
			/>
		) : undefined,
		onDirectReadCreated,
		client,
		draftConversationId: conversationId ?? state.conversationId,
		state,
		modelControl,
		modelLabel: shownModel
			? shortModelName(shownModel.label)
			: goneModelId
				? shortModelName(goneModelId)
				: germanCopy("Model", "Modell"),
		effort: efforts?.length
			? {
					options: efforts,
					value: reasoningEffort,
					onSelect: selectEffort,
					usesOwnAi,
				}
			: undefined,
		workspaceId,
		// A side chat follows the chat it belongs to.
		offerWithoutMemory: !sideChatParentId,
		onBrowseResources,
		pinnedTediId: pinnedTediId ?? (embedded ? WORKSPACE_AGENT : null),
		slot: composerSlot,
		newDraftScope,
		initialDraft,
		isolateNewDraftFiles,
		placeholder,
		label: composerLabel,
		recipientLoading: loadingRecipient,
		askOnOpen,
	};
	const disabledReason = viewOnly
		? VIEW_ONLY_CHAT_REASON
		: (composerOff ??
			(connection.phase === "unavailable"
				? "Workspace chat is unavailable on this origin. Use Home chat for now."
				: null));
	const canWarnAboutCredits =
		disabledReason === null &&
		!(chosenPlan && runsOnOwnAi(chosenPlan, shownModel)) &&
		// A refused reply says it itself.
		(listOpen || !refusedForCredits(state.turns.at(-1)));
	const canAnswer = Boolean(client) && !chatOff && disabledReason === null;
	const asked = state.turns.findLast((turn) => turn.question);
	const openQuestion =
		canAnswer &&
		asked?.question &&
		!state.turns
			.slice(state.turns.indexOf(asked) + 1)
			.some((later) => later.text && !later.runReport)
			? asked
			: undefined;
	/** The same words above the message box, in a chat and beside the list. */
	const composerNotice = (files: readonly WorkspaceChatComposerFile[]) => (
		<>
			{openQuestion?.question ? (
				<ComposerQuestion
					question={openQuestion.question}
					onAnswer={
						running || state.pendingSend
							? null
							: (choice) =>
									void send(
										choice,
										undefined,
										openQuestion.respondingTediId === null
											? WORKSPACE_AGENT
											: openQuestion.respondingTediId,
									)
					}
				/>
			) : null}
			{costNote}
			{modelNotice(files)}
			{isOwnComputerModelId(chosenPlan) || !files.length ? null : (
				<OwnPlanCheckedFiles workspaceId={workspaceId} files={files}>
					{(checked) => {
						const unreadable = agentUnreadablePdfs(checked, isLocalSession());
						return unreadable ? (
							<Text
								as="p"
								role="caption"
								tone="secondary"
								className="m-0 wrap-anywhere"
								aria-live="polite"
								data-unreadable-files
							>
								{unreadable}
							</Text>
						) : null;
					}}
				</OwnPlanCheckedFiles>
			)}
		</>
	);
	const costNote =
		extraModelIds.length && shownModel ? (
			<Text
				as="p"
				role="caption"
				tone="secondary"
				className="m-0"
				aria-live="polite"
				data-compare-cost
			>
				{compareCostNote(
					[shownModel.id, ...extraModelIds].map((id) =>
						runsOnOwnAi(
							id,
							state.models.find((model) => model.id === id),
						),
					),
					isLocalSession(),
				)}
			</Text>
		) : null;
	const modelNotice = (files: readonly WorkspaceChatComposerFile[]) =>
		replacedModelId && shownModel && !modelGone ? (
			<ReplacedModelNote
				replacedId={replacedModelId}
				answersNow={shownModel.label}
			/>
		) : isLocalSession() ? (
			<LocalFolderNote
				workspaceId={workspaceId}
				modelId={sentModelId ?? shownModelId}
			/>
		) : isOwnComputerModelId(chosenPlan) ? (
			<OwnPlanCheckedFiles
				workspaceId={workspaceId}
				files={isOwnPlanModelId(chosenPlan) ? files : []}
			>
				{(checked) => (
					<Text role="caption" tone="secondary" data-own-computer>
						{`${ownComputerAnswers(chosenPlan)} ${ownComputerLimits(chosenPlan)} ${isOwnPlanModelId(chosenPlan) && missedFiles(checked) ? `${missedFiles(checked)} ` : ""}Change this in Chat settings.`}
					</Text>
				)}
			</OwnPlanCheckedFiles>
		) : (listOpen || !composerProps.draftConversationId) &&
		  canWarnAboutCredits ? (
			<OwnPlanCheckedFiles
				workspaceId={workspaceId}
				files={ownPlans.length ? files : []}
			>
				{(checked) => (
					<CreditsLowNotice
						ownPlans={ownPlans}
						missedFiles={missedFiles(checked)}
						onUseOwnPlan={selectModel}
					/>
				)}
			</OwnPlanCheckedFiles>
		) : undefined;
	const { pair: compared, keep: keepAnswer } = useChatCompare(
		workspaceId,
		listOpen ? null : conversationId,
	);
	const comparedSide = compared?.sides.find(
		(side) => side.conversationId === conversationId,
	);
	const comparedAt = state.turns.findIndex(
		(turn) => turn.turnId === comparedSide?.turnId,
	);
	// A chat that went on after the two answers shows as any other chat.
	const comparing =
		compared &&
		!compared.kept &&
		comparedAt !== -1 &&
		comparedAt === state.turns.length - 1
			? compared
			: undefined;
	useChatPanelItems(state.turns, !sideChatParentId && !catchingUp);
	useRememberSeenReplies(
		workspaceId,
		state,
		!listOpen &&
			connected &&
			!catchingUp &&
			state.conversationId === conversationId,
	);
	const brief = (
		<WorkspaceChatBrief
			key={JSON.stringify([workspaceId, state.viewerId, conversationId])}
			connected={connected}
			workspaceId={workspaceId}
			state={state}
			conversationId={conversationId}
			select={onSelectConversation}
			onFreshChat={onFreshChat ?? (() => onSelectConversation(null))}
			freshChatDisabled={Boolean(onFreshChat) && catchingUp}
			catchingUp={catchingUp}
			unread={unreadByConversation}
			loadEarlier={connected ? () => client?.loadEarlier() : undefined}
			canWrite={!viewOnly && state.approvalMode?.mode !== "read_only"}
			ask={
				!listOpen &&
				connected &&
				!catchingUp &&
				!viewOnly &&
				!chatOff &&
				!running &&
				!state.pendingSend &&
				!isOwnComputerModelId(chosenPlan)
					? send
					: undefined
			}
		/>
	);
	if (listOpen) {
		return (
			<WorkspaceChatDropZone
				className="workspace-chat"
				data-testid="workspace-chat"
			>
				<ConversationList
					workspaceId={workspaceId}
					conversations={state.conversations}
					loading={loadingConversations}
					loadError={
						!state.conversationsLoaded &&
						(connection.phase === "reconnecting" ||
							connection.phase === "unavailable") ? (
							<LoadError
								title={germanCopy(
									"Chats could not be loaded",
									"Chats konnten nicht geladen werden",
								)}
								help={germanCopy(
									"The connection to the workspace chat failed.",
									"Die Verbindung zum Workspace-Chat ist fehlgeschlagen.",
								)}
								onRetry={() => client?.retry()}
							/>
						) : undefined
					}
					onOpenAgents={onOpenAgents}
					activeId={conversationId}
					activeRunning={running !== null}
					activePendingApprovals={waiting.length}
					onChange={changeConversation}
					onSelect={onSelectConversation}
					unread={unreadByConversation}
					notifications={chatNotifications}
					brief={brief}
					chatStates={state.chatStates}
					onStateChange={changeChatState}
				/>
				{viewOnlyNote}
				<Composer
					key="composer"
					{...composerProps}
					onSend={sendNewConversation}
					disabledReason={viewOnly ? VIEW_ONLY_CHAT_REASON : composerOff}
					autoFocus={autoFocusComposer}
					busy={false}
					onStop={null}
					notice={composerNotice}
				/>
			</WorkspaceChatDropZone>
		);
	}

	// The chat is in its own window; closing that window brings it back.
	if (poppedOut && poppedChat)
		return (
			<div className="workspace-chat" data-testid="workspace-chat-popped-out">
				<Empty
					title="This chat is open in its own window"
					contents={
						<Button onClick={() => bringChatBack(poppedChat)} variant="outline">
							{BRING_BACK_LABEL}
						</Button>
					}
				/>
			</div>
		);

	const details = conversationId ? (
		<Suspense fallback={null}>
			<WorkspaceChatDetails
				workspaceId={workspaceId}
				conversationId={conversationId}
				viewOnly={viewOnly}
				turns={catchingUp ? [] : state.turns}
			/>
		</Suspense>
	) : null;
	const thread = (
		<WorkspaceChatDropZone
			ref={chatPanel}
			className="workspace-chat relative"
			data-testid="workspace-chat"
		>
			{preview}
			{hideHeader ? null : (
				<ChatTopbar>
					<WorkspaceChatHeader
						workspaceId={workspaceId}
						conversationId={conversationId}
						embedded={embedded}
						title={title}
						currentConversation={currentConversation}
						unreadElsewhere={unreadElsewhere}
						client={client}
						connection={connection}
						brief={brief}
						changeConversation={changeConversation}
						onOpenList={onOpenList}
						onOpenSideChat={onOpenSideChat}
						onMove={() => setMovingChat(true)}
						running={running !== null}
						onShare={viewOnly ? undefined : () => setSharingChat(true)}
						onHandOff={viewOnly ? undefined : () => setHandingOff(true)}
						onSaveAsTask={
							canSaveTask && currentConversation
								? () => setSavingTask(true)
								: undefined
						}
						onOpenDetails={
							embedded || viewOnly
								? undefined
								: () => setDetailsFor(conversationId)
						}
					/>
				</ChatTopbar>
			)}
			{embedded && details ? <ChatDetails>{details}</ChatDetails> : null}
			{!embedded && details ? (
				<ChatDetailsSheet
					open={
						!viewOnly &&
						(detailsFor === conversationId || !!onDismissLinkedDetails)
					}
					onOpenChange={(open) => {
						setDetailsFor(open ? conversationId : null);
						if (!open) onDismissLinkedDetails?.();
					}}
				>
					{details}
				</ChatDetailsSheet>
			) : null}
			{currentConversation?.withoutMemory ? (
				<div className="workspace-chat-notice pt-2">
					<ChatWithoutMemoryNote />
				</div>
			) : null}
			{sharingChat && conversationId ? (
				<GuestShareDialog
					key={`share:${conversationId}`}
					workspaceId={workspaceId}
					conversationId={conversationId}
					onClose={() => setSharingChat(false)}
				/>
			) : null}
			{handingOff && conversationId ? (
				<Suspense fallback={null}>
					<ChatHandoffDialog
						key={`handoff:${conversationId}`}
						workspaceId={workspaceId}
						conversationId={conversationId}
						title={title}
						onClose={() => setHandingOff(false)}
					/>
				</Suspense>
			) : null}
			{savingTask && conversationId ? (
				<Suspense fallback={null}>
					<ChatTaskDialog
						key={`task:${conversationId}`}
						workspaceId={workspaceId}
						conversationId={conversationId}
						title={title}
						onClose={() => setSavingTask(false)}
					/>
				</Suspense>
			) : null}
			{movingChat && conversationId ? (
				<Suspense fallback={null}>
					<ChatMoveDialog
						key={`move:${conversationId}`}
						workspaceId={workspaceId}
						conversationId={conversationId}
						onClose={() => setMovingChat(false)}
					/>
				</Suspense>
			) : null}
			{history.confirmRewind}
			{comparing && conversationId ? (
				<ChatCompare
					key={`compare:${conversationId}`}
					workspaceId={workspaceId}
					pair={comparing}
					conversationId={conversationId}
					turns={state.turns}
					client={client}
					models={state.models}
					createClient={createClient}
					onKeep={
						viewOnly
							? undefined
							: (kept) => {
									keepAnswer(kept);
									if (kept !== conversationId) onSelectConversation(kept);
								}
					}
				/>
			) : (
				<ChatPinsContext
					value={{
						pins: state.pins ?? [],
						setPin:
							!viewOnly && conversationId && client?.setMessagePin
								? (target, note) =>
										client.setMessagePin?.(conversationId, {
											turnId: target.turnId,
											part: target.part,
											...(target.messageId
												? { messageId: target.messageId }
												: {}),
											note,
										})
								: null,
					}}
				>
					<Thread
						workspaceId={workspaceId}
						conversationId={conversationId}
						searchMessageId={searchMessageId}
						createdId={conversationId === null ? state.conversationId : null}
						onInput={(text) =>
							fillComposer.current?.((draft) => appendTypedText(draft, text)) ??
							false
						}
						onQuote={
							viewOnly
								? undefined
								: (text, comment) => quoteInComposer.current?.(text, comment)
						}
						onStartSideChat={
							onStartSideChat && !viewOnly
								? (text) => onStartSideChat.start(text)
								: undefined
						}
						onCarryAnswer={onCarryAnswer}
						emptyText={emptyText}
						starters={starters}
						turns={state.turns}
						firstUnread={firstUnread}
						chatApproval={chatApproval}
						onCaughtUp={onCaughtUp}
						seen={state.seen}
						browserView={state.browserView}
						canSaveFiles={!viewOnly}
						viewerId={state.viewerId}
						models={state.models}
						onTrackWork={
							!viewOnly && !chatOff && client && connection.phase === "open"
								? (offerId, doneWhen, projectId) => {
										if (!client.trackWork(offerId, doneWhen, projectId))
											toast.error(
												"Chat disconnected before the task could be tracked.",
											);
									}
								: undefined
						}
						onSelectInvestigationOffer={
							!viewOnly && !chatOff && client && connection.phase === "open"
								? (offerId) => client.selectInvestigationOffer(offerId)
								: undefined
						}
						onResumeRead={
							!viewOnly &&
							!chatOff &&
							client &&
							!isOwnComputerModelId(chosenPlan)
								? (turn) => {
										const current = client.getSnapshot();
										if (
											client.getConversationId() !== turn.conversationId ||
											current.connection.phase !== "open" ||
											current.catchingUp ||
											current.state.pendingSend ||
											activeTurn(current.state) ||
											current.state.turns.at(-1)?.turnId !== turn.turnId
										)
											return false;
										client.sendTurn({
											text: "The account is connected. Retry only the blocked read from my last request. Do not repeat any other actions.",
											resumeReadOfTurnId: turn.turnId,
											modelId: sentModelId,
											...(turn.respondingTediId
												? { tediId: turn.respondingTediId }
												: { answerer: "agent" as const }),
										});
										return true;
									}
								: undefined
						}
						onResumeWork={
							!viewOnly &&
							!chatOff &&
							client &&
							connected &&
							!catchingUp &&
							!running &&
							!state.pendingSend &&
							!isOwnComputerModelId(chosenPlan)
								? (sourceConversationId, workItemId) => {
										const current = client.getSnapshot();
										if (
											sourceConversationId !== conversationId ||
											client.getConversationId() !== conversationId ||
											current.connection.phase !== "open" ||
											current.catchingUp ||
											current.state.pendingSend ||
											activeTurn(current.state)
										)
											return;
										client.sendTurn({
											text: "Resume linked task",
											resumeWorkItemId: workItemId,
											modelId: sentModelId,
											...(reasoningEffort ? { reasoningEffort } : {}),
										});
									}
								: undefined
						}
						pendingSend={state.pendingSend}
						sendConnectionOpen={connection.phase === "open"}
						catchingUp={catchingUp && conversationId !== null}
						remembered={remembered}
						followUps={
							<FollowUps
								shortcutsRef={followUpShortcuts}
								key={conversationId ?? "new"}
								messages={state.queued}
								turns={state.turns}
								waitingToSend={
									waitingToSend +
									(running && state.pendingSend && !connected ? 1 : 0)
								}
								workspaceId={workspaceId}
								canSaveFiles={!viewOnly}
								tediNames={tediNames}
								viewerId={state.viewerId}
								online={connected}
								catchingUp={catchingUp}
								lastError={state.lastError}
								onChangeMessage={
									!viewOnly && client && !chatOff
										? (change) => {
												const sent = client.changeQueuedMessage(change);
												if (!sent)
													toast.error(
														"The follow-up couldn't be changed. Try again when chat reconnects.",
													);
												return sent;
											}
										: undefined
								}
							/>
						}
						renderAfterMessages={
							conversationId && !viewOnly && !isLocalSession()
								? (ready) => (
										<div className="workspace-chat-credit-slot" role="status">
											{canWarnAboutCredits ? (
												<CreditsLowNotice
													key={JSON.stringify([workspaceId, conversationId])}
													afterMessages={ready}
													ownPlans={ownPlans}
													missedFiles={missedFiles()}
													onUseOwnPlan={selectModel}
												/>
											) : null}
										</div>
									)
								: undefined
						}
						hasEarlier={state.hasEarlier}
						onLoadEarlier={() => client?.loadEarlier()}
						onPreview={onPreview}
						onDecide={(approvalId, decision, options) => {
							if (!viewOnly)
								client?.decideApproval(approvalId, decision, options);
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
								: (turn, modelId) => {
										if (modelId) selectModel(modelId);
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
											undefined,
											undefined,
											undefined,
											undefined,
											modelId,
										);
									}
						}
						questionAtComposer={canAnswer}
						onEdit={
							!client || chatOff || viewOnly || running || state.pendingSend
								? null
								: history.askRewind
						}
						onFork={!client || viewOnly ? null : history.fork}
						onOpenChat={onSelectConversation}
						onInspectMemory={
							composerOff ? undefined : (command) => void send(command)
						}
						onStopPart={
							client && !viewOnly
								? (turnId) => client.cancelTurn(turnId)
								: undefined
						}
						onStarter={
							viewOnly || connection.phase === "unavailable"
								? null
								: (text) => fillComposer.current?.(text)
						}
					/>
				</ChatPinsContext>
			)}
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
							{germanCopy("Try again", "Erneut versuchen")}
						</Button>
					}
				/>
			) : state.lastError &&
			  state.lastError.code !== "not_connected" &&
			  !viewOnly ? (
				<Alert className="workspace-chat-notice" variant="destructive">
					<WarningCircle aria-hidden />
					<AlertDescription>
						{state.lastError.code === "sample_data"
							? germanCopy(
									state.lastError.message,
									"In den Beispieldaten kannst du Chats nur lesen. Deine Nachricht wurde nicht gesendet.",
								)
							: state.lastError.message}
					</AlertDescription>
				</Alert>
			) : null}
			{viewOnly ? null : (
				<ApprovalTray
					key={conversationId ?? "new"}
					approvals={waiting}
					onFocusComposer={() =>
						chatPanel.current
							?.querySelector<HTMLElement>(
								"[data-workspace-chat-input]:not(:disabled):not([aria-disabled=true])",
							)
							?.focus()
					}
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
			{viewOnly || !conversationId ? null : (
				<GuestRequests
					key={`guest:${conversationId}`}
					workspaceId={workspaceId}
					conversationId={conversationId}
					canSend={!chatOff && connected && !catchingUp && !state.pendingSend}
					onSend={(text) => {
						const message = `A guest asked, and I approved sending it:\n\n${text}`;
						// A send the chat refuses now stays in the composer.
						if (!send(message))
							fillComposer.current?.((draft) =>
								draft.trim() ? `${draft}\n\n${message}` : message,
							);
					}}
				/>
			)}
			{viewOnlyNote}
			{compared && !comparing && conversationId && comparedAt !== -1 ? (
				<ChatCompareNote
					pair={compared}
					conversationId={conversationId}
					onOpen={onSelectConversation}
				/>
			) : null}
			<ReadAloudBar
				replyIds={state.turns.map((turn) => turn.turnId)}
				thread={chatPanel}
			/>
			{comparing ? null : (
				<Composer
					key="composer"
					{...composerProps}
					onSend={(
						text,
						attachments,
						tediId,
						files,
						focus,
						backgroundTask,
						delivery,
						initialApprovalMode,
						withoutMemory,
					) => {
						const id = send(
							text,
							attachments,
							tediId,
							undefined,
							files,
							focus,
							backgroundTask,
							delivery,
							undefined,
							initialApprovalMode,
							withoutMemory,
						);
						return id;
					}}
					fillRef={fillComposer}
					restoreRef={restoreComposer}
					quoteRef={quoteInComposer}
					onFork={fork}
					onSideQuestion={askInSideChat}
					disabledReason={disabledReason}
					autoFocus={!chatApproval && (!embedded || autoFocusComposer)}
					busy={running !== null || state.pendingSend !== null}
					followUpShortcuts={followUpShortcuts}
					onWaitingToSendChange={setWaitingToSend}
					onStop={
						running && client && !viewOnly
							? () => client.cancelTurn(running.turnId)
							: null
					}
					notice={composerNotice}
					usage={
						!isLocalSession() &&
						state.conversationId && (
							<ConversationUsageRing
								key={state.conversationId}
								workspaceId={workspaceId}
								conversationId={state.conversationId}
								settledRunCount={
									state.turns.filter((turn) => turn.status !== "running").length
								}
								lastFinishedAt={
									state.turns.findLast((turn) => turn.finishedAt)?.finishedAt
								}
							/>
						)
					}
				/>
			)}
		</WorkspaceChatDropZone>
	);
	return (
		<ChatUploadsContext.Provider value={{ workspaceId, turns: state.turns }}>
			{thread}
		</ChatUploadsContext.Provider>
	);
}
