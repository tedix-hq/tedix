import { useReloadHold } from "@/lib/background-reload";
import "./canvas-page.css";
import {
	composerTediTarget,
	rememberComposerTediPick,
} from "@/lib/home-chat-model";
import { usePushConversation } from "@/lib/use-push-conversation";
import { isLocalAiUnavailable, isLocalWorkersAi } from "@/lib/local-inference";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	emptyProvisionalSends,
	type ProvisionalSendAction,
	type ProvisionalSendMap,
	reduceProvisionalSends,
	takeCarriedProvisionalFirstTurn,
} from "@/lib/provisional-send";
import {
	useActiveTedis,
	usePickableTedis,
	useTediNames,
	useTediRosterPending,
} from "@/lib/use-tedi-names";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { readOnlyToolCatalogQueryOptions } from "@/components/chat-direct-read";
import type { FirstSendInFlight } from "@/components/chat-polling";
import { usePollingVisible } from "@/lib/use-polling-visible";
import {
	type ChatContext,
	chatDraftKey,
	newHomeConversationId,
	restoreChatDraft,
} from "@/components/chat-transcript";
import type { SetDraft } from "./composer-input-controls";
import { useChatAttachments } from "./use-chat-attachments";
import { WorkspaceChatDropZone } from "./workspace-chat-attach";
import { useChatModelSelection } from "./use-chat-model-selection";
import { useChatApprovals } from "./use-chat-approvals";
import { useChatRunControls } from "./use-chat-run-controls";
import { useChatStream } from "./use-chat-stream";
import {
	readRecoverableChatSend,
	RECOVERED_SEND_NOTICE,
	type RecoverableChatSend,
} from "./chat-send-recovery";
import { ChatThreadApprovals } from "./chat-thread-approvals";
import { ChatThreadBody, useChatThreadTranscript } from "./chat-thread-body";
import { ChatThreadHeader } from "./chat-thread-header";
import { ChatThreadRunNotices } from "./chat-thread-run-notices";
import { PersonBrowserChat } from "./person-browser-tabs";
import type { CarriedAnswer } from "@/lib/carried-answer";
import type { StartSideChat } from "./start-side-chat-button";
import { useChatThreadSend } from "./use-chat-thread-send";

export function ChatThread({
	conversationId,
	searchMessageId,
	onConversationCreated,
	onSendStarted,
	context,
	workspaceId,
	composerOnly = false,
	recoverPendingSend = false,
	autoFocusComposer = false,
	onSendMessageReady,
	onOutputCreated,
	onStartSideChat,
	onCarryAnswer,
	detailsActions,
}: {
	/** `null` = fresh conversation not yet created; the first send creates it. */
	conversationId: string | null;
	searchMessageId?: string;
	/** Reveal the transcript without replacing this thread's pending send state. */
	onSendStarted?: () => void;
	onConversationCreated?: (
		conversationId: string,
		workspaceId?: string,
	) => void;
	context?: ChatContext;
	/** Canonical host Workspace; required for durable Workspace conversation association. */
	workspaceId?: string;
	/**
	 * Render only the composer beneath the conversation list. The first send
	 * creates the conversation through the same path as the full thread.
	 */
	composerOnly?: boolean;
	/** Restore on page entry; an explicit New action starts a fresh composer. */
	recoverPendingSend?: boolean;
	/**
	 * Focus the composer when the thread mounts or changes conversation. The
	 * Workspace's chat-first layout sets it so the first-send navigation from
	 * `/chat` (a new route tree, so a new composer) lands with the caret where
	 * the user just was.
	 */
	autoFocusComposer?: boolean;
	/** Lets an adjacent user-facing control enqueue a message through this chat. */
	onSendMessageReady?: (send: (content: string) => void) => void;
	/**
	 * An assistant message that arrived while this thread was open links an
	 * output (`/outputs/<id>`), typically the receipt of a create. History
	 * loaded on open or by "Load earlier" never fires it.
	 */
	onOutputCreated?: (outputId: string) => void;
	onStartSideChat?: StartSideChat;
	/** Quotes an answer in a new private chat, as an unsent draft. */
	onCarryAnswer?: (answer: CarriedAnswer) => void;
	/** Conversation-level actions shown in the "Chat details" panel. */
	detailsActions?: ReactNode;
}) {
	const pushVisibilityRef = usePushConversation(
		composerOnly ? null : conversationId,
	);
	const queryClient = useQueryClient();
	const pollingVisible = usePollingVisible();
	const tediNames = useTediNames();
	const activeTedis = useActiveTedis();
	const pickableTedis = usePickableTedis();
	const tediRosterPending = useTediRosterPending();
	// Null sends to Home, which routes the message itself. A picked tedi is
	// sent as an explicit delegation, like the embedded widget's switcher.
	// A pick made in a composer wins and is remembered per conversation, so it
	// survives the thread being rebuilt; otherwise the conversation keeps the
	// tedi of the person's latest message (resolved below, once its runs load).
	const [, redrawAfterTediPick] = useState(0);
	const localAiUnavailable = isLocalAiUnavailable();
	const localWorkersAi = isLocalWorkersAi();

	// Idempotent message cache: keyed by message id, merged into ordered state.
	const cacheRef = useRef(new Map<string, HomeMessage>());
	// Which conversation the cache currently belongs to. Pre-set to the enqueue
	// echo when a fresh conversation is created so the prop flip keeps the cache.
	const cacheConversationRef = useRef<string | null>(conversationId);
	// A New thread has no route id until its first turn succeeds. Hold the id
	// across retries so failed first turns cannot create multiple conversations.
	const recoveryKey = `tedix-os:chat-bootstrap:${workspaceId ?? "home"}`;
	const [recoveredSend] = useState(() => {
		if (!recoverPendingSend) return null;
		const request = readRecoverableChatSend(recoveryKey);
		return request &&
			(conversationId === null || conversationId === request.conversationId)
			? request
			: null;
	});
	const recoveryRequestRef = useRef<RecoverableChatSend | null>(recoveredSend);
	const newConversationIdRef = useRef<string | null>(
		recoveredSend?.conversationId ?? null,
	);
	if (conversationId === null && newConversationIdRef.current === null) {
		newConversationIdRef.current = newHomeConversationId();
	}
	const sendTargetRef = useRef(conversationId ?? newConversationIdRef.current);
	sendTargetRef.current = conversationId ?? newConversationIdRef.current;
	const mountedRef = useRef(false);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const isCurrentSend = (target: string) =>
		mountedRef.current && sendTargetRef.current === target;
	const [messages, setMessages] = useState<HomeMessage[]>([]);
	// Output ids already linked when this conversation's transcript first
	// loaded (plus older pages). Null until that first load: anything linked
	// later arrived live and is announced through `onOutputCreated`.
	const knownOutputIdsRef = useRef<Set<string> | null>(null);
	const [historyCursor, setOlderCursor] = useState<string | null>();
	const olderCursor =
		cacheConversationRef.current === conversationId ? historyCursor : undefined;
	const cursorInitializedRef = useRef(false);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const [loadEarlierError, setLoadEarlierError] = useState<unknown>(null);

	const [pendingRunId, setPendingRunId] = useState<string | null>(null);
	// A brand-new thread's first send, while its enqueue is in flight. See
	// `firstSendConfirmPollMs`: the transcript is read under the minted id so
	// the turn shows as sent once its durable row exists, not at the response.
	const [firstSendInFlight, setFirstSendInFlight] =
		useState<FirstSendInFlight | null>(recoveredSend);
	const [notice, setNotice] = useState<string | null>(null);
	// The send failure's cause: shown only as a plain category and reference.
	const [sendError, setSendError] = useState<unknown>(
		recoveredSend ? RECOVERED_SEND_NOTICE : null,
	);
	const [sendErrorUnknown, setSendErrorUnknown] = useState(
		Boolean(recoveredSend),
	);
	// Held until the send settles successfully; a retry reuses the same key.
	const idempotencyKeyRef = useRef<string | null>(
		recoveredSend?.idempotencyKey ?? null,
	);
	const unknownBootstrapKeyRef = useRef<string | null>(
		recoveredSend?.idempotencyKey ?? null,
	);

	// Provisional turns reconcile by key. A saved bootstrap restores its unknown
	// overlay on reload; established-thread overlays remain ephemeral.
	const [provisional, setProvisional] = useState<ProvisionalSendMap>(() => {
		let initial = takeCarriedProvisionalFirstTurn(conversationId);
		if (recoveredSend) {
			initial = reduceProvisionalSends(initial, {
				type: "send",
				...recoveredSend,
				at: new Date().toISOString(),
			});
			initial = reduceProvisionalSends(initial, {
				type: "unknown",
				idempotencyKey: recoveredSend.idempotencyKey,
				error: RECOVERED_SEND_NOTICE,
			});
		}
		return initial;
	});
	const dispatchProvisional = useCallback((action: ProvisionalSendAction) => {
		setProvisional((current) => reduceProvisionalSends(current, action));
	}, []);

	const [draft, setDraft] = useState(() =>
		recoveredSend ? "" : restoreChatDraft(window.localStorage, conversationId),
	);
	const [directReadOpen, setDirectReadOpen] = useState(false);
	const operationalContext = useQuery(operationalContextQueryOptions());
	const organizationId = operationalContext.data?.organization.id;
	const readOnlyCatalog = useQuery({
		...readOnlyToolCatalogQueryOptions(organizationId),
		enabled: directReadOpen,
	});

	const scrollRef = useRef<HTMLDivElement | null>(null);
	const composerRef = useRef<HTMLTextAreaElement | null>(null);
	// See `autoFocusComposer`: the caret follows the user across the first-send
	// route change from `/chat` into the Workspace.
	useEffect(() => {
		if (!autoFocusComposer) return;
		composerRef.current?.focus();
	}, [autoFocusComposer, conversationId]);
	// Distance from the bottom recorded before an older-page prepend; restored
	// in useLayoutEffect so the viewport does not jump.
	const prependAnchorRef = useRef<number | null>(null);
	const stickToBottomRef = useRef(true);
	// Mirror of stickToBottomRef that drives the "jump to latest" affordance;
	// setState with an unchanged value is a React no-op, so per-scroll updates
	// stay cheap.
	const [pinnedToBottom, setPinnedToBottom] = useState(true);

	// Reset all per-conversation state when the thread switches — unless the
	// "switch" is the prop catching up to the conversation this thread just
	// created via enqueue (cacheConversationRef was pre-set in onSuccess).
	useEffect(() => {
		if (cacheConversationRef.current === conversationId) return;
		cacheConversationRef.current = conversationId;
		// Leaving the synthetic New state starts the next New thread from a
		// distinct id. Keep it only while this same new thread is resolving.
		newConversationIdRef.current =
			conversationId === null ? newHomeConversationId() : null;
		sendTargetRef.current = conversationId ?? newConversationIdRef.current;
		modelSelection.setPickedModel(null);
		cacheRef.current = new Map();
		knownOutputIdsRef.current = null;
		cursorInitializedRef.current = false;
		stickToBottomRef.current = true;
		setPinnedToBottom(true);
		prependAnchorRef.current = null;
		idempotencyKeyRef.current = null;
		unknownBootstrapKeyRef.current = null;
		recoveryRequestRef.current = null;
		setFirstSendInFlight(null);
		setMessages([]);
		setOlderCursor(undefined);
		setLoadingEarlier(false);
		setLoadEarlierError(null);
		setPendingRunId(null);
		setNotice(null);
		runControls.setSteeringError(null);
		runControls.steeringRequestRef.current = null;
		setSendError(null);
		setSendErrorUnknown(false);
		attachmentDraft.resetAttachments();
		// Provisional sends are ephemeral. The draft comes from localStorage.
		setProvisional(emptyProvisionalSends());
		setDraft(restoreChatDraft(window.localStorage, conversationId));
	}, [conversationId]);

	const stream = useChatStream({
		conversationId,
		pendingRunId,
		cacheConversationRef,
		pollingVisible,
	});
	const {
		isActive,
		runSet,
		runReadStatus,
		conversationStreamStatus,
		transportActions,
	} = stream;
	useReloadHold(
		isActive || pendingRunId !== null || firstSendInFlight !== null,
	);
	const tediTarget = composerTediTarget(
		conversationId,
		newConversationIdRef.current,
		runSet?.runs,
	);
	const selectedTediId = tediTarget.tediId;
	// Sending waits while the answer could still turn out to be a tedi: the
	// conversation's runs are loading, or its tedi's name is. With no active
	// tedis there is nobody to pick, so Home is the answer.
	const tediTargetKnown = tediRosterPending
		? tediTarget.known && selectedTediId === null
		: tediTarget.known || activeTedis.length === 0;
	const pickTedi = (tediId: string | null) => {
		const target = conversationId ?? newConversationIdRef.current;
		if (target === null) return;
		rememberComposerTediPick(target, tediId);
		redrawAfterTediPick((count) => count + 1);
	};
	const selectedTediName = selectedTediId
		? (activeTedis.find((tedi) => tedi.id === selectedTediId)?.name ?? null)
		: null;
	const modelSelection = useChatModelSelection({
		conversationId,
		runSet,
		localWorkersAi,
	});
	const { selectedModelRef, goneModelRef, imageRefusal } = modelSelection;
	const attachmentDraft = useChatAttachments(imageRefusal);
	const runControls = useChatRunControls({
		conversationId,
		runSet,
		pendingRunId,
		organizationId,
		transportActions,
		isCurrentSend,
		setDraft,
		refetchTranscript: () => {
			void transcriptState.transcript.refetch();
		},
		queryClient,
		setPendingRunId,
	});
	const approvals = useChatApprovals({
		conversationId,
		runSet,
		authority: operationalContext.data?.authority,
		scrollRef,
		composerOnly,
		conversationStreamStatus,
		queryClient,
		transportActions,
	});
	const { blockingApprovalCards } = approvals;
	const transcriptState = useChatThreadTranscript({
		conversationId,
		searchMessageId,
		workspaceId,
		composerOnly,
		onConversationCreated,
		onOutputCreated,
		queryClient,
		isCurrentSend,
		recoveryKey,
		stream,
		runControls,
		approvals,
		scrollRef,
		stickToBottomRef,
		prependAnchorRef,
		cursorInitializedRef,
		knownOutputIdsRef,
		cacheRef,
		cacheConversationRef,
		newConversationIdRef,
		idempotencyKeyRef,
		unknownBootstrapKeyRef,
		recoveryRequestRef,
		messages,
		setMessages,
		olderCursor,
		setOlderCursor,
		loadingEarlier,
		setLoadingEarlier,
		loadEarlierError,
		setLoadEarlierError,
		setPinnedToBottom,
		pendingRunId,
		setPendingRunId,
		firstSendInFlight,
		setFirstSendInFlight,
		setSendError,
		setSendErrorUnknown,
		provisional,
		dispatchProvisional,
	});
	const {
		transcript,
		displayMessages,
		executionLinks,
		offeredWorkflow,
		showRunning,
		provisionalSends,
		showTranscriptSkeleton,
		hasContent,
		finishedDelegations,
		liveDelegations,
		agentRuns,
		loadEarlier,
		handleScroll,
		jumpToLatest,
	} = transcriptState;
	const sendControls = useChatThreadSend({
		conversationId,
		workspaceId,
		context,
		organizationId,
		onConversationCreated,
		onSendStarted,
		onSendMessageReady,
		queryClient,
		isCurrentSend,
		recoveryKey,
		cacheRef,
		cacheConversationRef,
		newConversationIdRef,
		idempotencyKeyRef,
		unknownBootstrapKeyRef,
		recoveryRequestRef,
		stickToBottomRef,
		composerRef,
		setMessages,
		setDraft,
		setSendError,
		setSendErrorUnknown,
		setNotice,
		setFirstSendInFlight,
		setPendingRunId,
		setDirectReadOpen,
		dispatchProvisional,
		attachmentDraft,
		runControls,
		selectedModelRef,
		modelGone: !localWorkersAi && goneModelRef !== null,
		selectedTediId,
		selectedTediName,
		tediTargetKnown,
		localAiUnavailable,
		localWorkersAi,
		isActive,
		transportActions,
	});
	const { send, directRead, startDirectRead, startSend, regenerate } =
		sendControls;

	const updateDraft: SetDraft = useCallback(
		(next) =>
			setDraft((current) => {
				const value = typeof next === "function" ? next(current) : next;
				try {
					if (value) {
						window.localStorage.setItem(chatDraftKey(conversationId), value);
					} else {
						window.localStorage.removeItem(chatDraftKey(conversationId));
					}
				} catch {
					// draft persistence is best-effort
				}
				return value;
			}),
		[conversationId],
	);
	const parentDraft = onStartSideChat?.parentDraft;
	useEffect(() => {
		if (!parentDraft || !conversationId) return;
		parentDraft.current = (conclusion) => {
			if (!composerRef.current) return false;
			updateDraft((previous) =>
				previous ? previous + "\n\n" + conclusion : conclusion,
			);
			return true;
		};
		return () => {
			parentDraft.current = null;
		};
	}, [conversationId, parentDraft, updateDraft]);
	const submit = useCallback(() => {
		void startSend(draft);
	}, [draft, startSend]);

	return (
		<WorkspaceChatDropZone
			ref={pushVisibilityRef}
			className={
				composerOnly
					? "flex min-h-0 flex-col gap-4"
					: "flex h-full min-h-0 flex-col gap-4"
			}
		>
			{!composerOnly && conversationId && selectedTediId ? (
				<PersonBrowserChat
					conversationId={conversationId}
					tediId={selectedTediId}
				/>
			) : null}
			<ChatThreadHeader
				conversationId={conversationId}
				composerOnly={composerOnly}
				detailsActions={detailsActions}
				runSet={runSet}
				workspaceId={workspaceId}
				context={context}
				messages={displayMessages}
				agentRuns={agentRuns}
				approvals={approvals.approvalCards}
			/>
			{conversationId && runReadStatus ? (
				<p role="status" className="type-tedix-caption text-kumo-subtle">
					{runReadStatus === "unavailable"
						? "Run details are temporarily unavailable."
						: "Some run details are temporarily unavailable."}
				</p>
			) : null}
			<ChatThreadBody
				conversationId={conversationId}
				composerOnly={composerOnly}
				runSet={runSet}
				transcriptProps={{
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
					onStartSideChat: onStartSideChat?.start,
					onCarryAnswer:
						onCarryAnswer &&
						((answer) =>
							onCarryAnswer({
								...answer,
								tediId: selectedTediId ?? undefined,
							})),
				}}
				composerProps={{
					conversationId,
					composerOnly,
					workspaceId,
					messages: displayMessages,
					hasContent,
					draft,
					updateDraft,
					composerRef,
					submit,
					attachmentDraft,
					send,
					runControls,
					firstSendInFlight,
					directRead,
					openDirectRead: () => setDirectReadOpen(true),
					activeTedis,
					pickableTedis,
					tediTargetKnown,
					selectedTediName,
					pickTedi,
					localWorkersAi,
					localAiUnavailable,
					modelSelection,
					runSet,
				}}
				localAiUnavailable={localAiUnavailable}
				showDirectRead={directReadOpen && blockingApprovalCards.length === 0}
				readOnlyCatalog={readOnlyCatalog}
				directRead={directRead}
				setDirectReadOpen={setDirectReadOpen}
				startDirectRead={startDirectRead}
			>
				<ChatThreadRunNotices
					runControls={runControls}
					notice={notice}
					sendError={sendError}
					sendErrorUnknown={sendErrorUnknown}
					provisional={provisional}
					idempotencyKeyRef={idempotencyKeyRef}
					sendControls={sendControls}
					firstSendInFlight={firstSendInFlight}
					transcript={transcriptState.transcript}
				/>
				<ChatThreadApprovals approvals={approvals} />
			</ChatThreadBody>
		</WorkspaceChatDropZone>
	);
}
