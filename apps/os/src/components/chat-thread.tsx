import {
	composerTediTarget,
	rememberComposerTediPick,
} from "@/lib/home-chat-model";
import "./canvas-page.css";
import { usePushConversation } from "@/lib/use-push-conversation";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	desktopDemoChatOff,
	isLocalAiUnavailable,
	isLocalWorkersAi,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collapsible, CollapsibleContent } from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { ConversationCapabilityPalette } from "@/components/conversation-capability-palette";
import { osApi, osDirectReadApi } from "@/lib/api";
import {
	observeScrollResize,
	isNearBottom,
} from "@tedix/chat-transport/composer-semantics";
import { offeredWorkflowFromRuns } from "@/components/chat-cards";
import { errorMessage } from "@/lib/orpc-error";
import {
	emptyProvisionalSends,
	hasProvisionalSend,
	isUnknownSendOutcome,
	listProvisionalSends,
	type ProvisionalSendAction,
	type ProvisionalSendMap,
	provisionalSendMessageId,
	reduceProvisionalSends,
	takeCarriedProvisionalFirstTurn,
} from "@/lib/provisional-send";
import type { ChatTransportActions } from "@/lib/use-capn-chat";
import { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import {
	useActiveTedis,
	usePickableTedis,
	useTediNames,
	useTediRosterPending,
} from "@/lib/use-tedi-names";
import {
	homeMessagesQueryKey,
	homeMessagesQueryOptions,
	homeRunSetQueryKey,
} from "@/lib/query-options/home";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
import { ContextUsedInspector } from "@/components/chat-context-used";
import { DirectReadPanel } from "@/components/chat-direct-read-composer";
import { ConversationWaitLines } from "@/components/chat-wait-line";
import {
	type DirectReadCommand,
	type DirectReadRequest,
	parseDirectReadCommand,
	readOnlyToolCatalogQueryOptions,
} from "@/components/chat-direct-read";
import {
	ApprovalInputGate,
	ConversationCostChip,
	SendFailureBanner,
} from "@/components/chat-message-parts";
import {
	type FirstSendInFlight,
	MESSAGES_PAGE_LIMIT,
	RUN_POLL_INTERVAL_MS,
	firstSendConfirmPollMs,
	shouldPollTranscript,
	transientTranscriptRetryMs,
} from "@/components/chat-polling";
import { pollingBackoff } from "@/lib/polling-backoff";
import { usePollingVisible } from "@/lib/use-polling-visible";
import {
	ACTIVE_RUN_STATUSES,
	type ChatContext,
	activeDelegations,
	finishedDelegationsByMessage,
	applyDelegatedRunPreviews,
	chatDraftKey,
	conversationIdForSend,
	encodeChatContext,
	executionLinkMessageIds,
	invalidateHomeTranscript,
	invalidateOnFocus,
	mergeHomeMessages,
	needsDelegationChoice,
	newHomeConversationId,
	nextIdempotencyKey,
	restoreChatDraft,
	userMessageFromEnqueue,
} from "@/components/chat-transcript";
import { useChatAttachments } from "./use-chat-attachments";
import { useChatModelSelection } from "./use-chat-model-selection";
import { useChatApprovals } from "./use-chat-approvals";
import { useChatRunControls } from "./use-chat-run-controls";
import { useChatStream } from "./use-chat-stream";
import {
	readRecoverableChatSend,
	saveRecoverableChatSend,
	FIRST_SEND_PENDING_MS,
	RECOVERED_SEND_NOTICE,
	type RecoverableChatSend,
} from "./chat-send-recovery";
import { ChatThreadComposer } from "./chat-thread-composer";
import { ChatThreadTranscript } from "./chat-thread-transcript";

export function ChatThread({
	conversationId,
	onConversationCreated,
	onSendStarted,
	context,
	workspaceId,
	composerOnly = false,
	recoverPendingSend = false,
	autoFocusComposer = false,
	onSendMessageReady,
	onOutputCreated,
	detailsActions,
	detailsOpen = false,
}: {
	/** `null` = fresh conversation not yet created; the first send creates it. */
	conversationId: string | null;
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
	/** Conversation-level actions shown in the "Chat details" panel. */
	detailsActions?: ReactNode;
	/** The header's "Chat details" icon button owns this toggle. */
	detailsOpen?: boolean;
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
	const onOutputCreatedRef = useRef(onOutputCreated);
	onOutputCreatedRef.current = onOutputCreated;
	const [olderCursor, setOlderCursor] = useState<string | null>(null);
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
	const directReadRetryRef = useRef<DirectReadRequest | null>(null);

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
	const [includeContext, setIncludeContext] = useState(Boolean(context));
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
		setOlderCursor(null);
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
		realtimeDegraded,
		overlays,
		conversationStreamStatus,
		transportActions,
		recordRendered,
		toolFramesRef,
		toolFrameCount,
	} = stream;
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
	const { selectedModelRef, imageRefusal } = modelSelection;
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
			void transcript.refetch();
		},
		queryClient,
		setPendingRunId,
	});
	const { steering, steeringError } = runControls;
	const offeredWorkflow = useMemo(
		() => offeredWorkflowFromRuns(runSet?.runs ?? []),
		[runSet],
	);
	const displayMessages = useMemo(
		() =>
			applyDelegatedRunPreviews(
				messages.filter(
					(message) =>
						!steering.data?.messages.some(
							(queued) =>
								queued.status !== "read" &&
								queued.id === asRecord(message.metadata?.metadata)?.steeringId,
						),
				),
				runSet?.runs ?? [],
			),
		[messages, runSet, steering.data],
	);
	const executionLinks = useMemo(
		() => executionLinkMessageIds(displayMessages),
		[displayMessages],
	);
	// Render latency: `terminal_received` fires when the finalize frame lands,
	// but the reader is still looking at the streaming overlay until the durable
	// row replaces it. Reporting from here — the only place that knows a durable
	// assistant row is on screen — closes the last unmeasured leg of a turn and
	// completes the vocabulary the embedded lane already emits in full.
	//
	// Deliberately not inside `visibleOverlays`: that is a pure filter called
	// during render, and telemetry there would fire on every unrelated commit.
	// The correlation store dedupes per run, so this effect may run freely.
	useEffect(() => {
		for (const message of displayMessages) {
			if (message.role !== "assistant" || !message.runId) continue;
			if (message.status === "pending" || message.status === "streaming")
				continue;
			recordRendered(message.runId);
		}
	}, [displayMessages, recordRendered]);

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
	const {
		approvalCards,
		blockingApprovalCards,
		approvalCardInView,
		showApprovalCard,
	} = approvals;
	// Focus convergence: a window-focus listener invalidates the run set and
	// newest transcript slice (see `invalidateOnFocus` for why a listener over
	// `refetchOnWindowFocus: "always"`). Multi-tab convergence follows from
	// the idempotent id-keyed caches + this focus revalidation.
	useEffect(() => {
		const onFocus = () => invalidateOnFocus(queryClient, conversationId);
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [queryClient, conversationId]);

	const transcriptConversationId =
		conversationId ?? firstSendInFlight?.conversationId ?? null;
	const transcript = useQuery({
		...homeMessagesQueryOptions(
			transcriptConversationId ?? "",
			MESSAGES_PAGE_LIMIT,
		),
		enabled: transcriptConversationId !== null,
		// Until the first turn's row exists the read is refused or empty; the
		// next poll is the retry.
		...(conversationId === null ? { retry: false } : {}),
		// While a run is live, refresh the newest slice so streaming/completed
		// assistant rows land; the id-keyed merge makes re-delivery a no-op.
		refetchInterval: (query) => {
			if (conversationId === null)
				return firstSendConfirmPollMs(
					firstSendInFlight,
					query.state.data?.messages,
				);
			if (
				shouldPollTranscript({
					isActive,
					pendingRun: pendingRunId !== null,
					realtimeDegraded,
				})
			)
				return pollingBackoff(query, RUN_POLL_INTERVAL_MS, 30_000);
			// A transient read failure clears itself without a manual reload.
			return query.state.status === "error"
				? transientTranscriptRetryMs(
						query.state.error,
						query.state.errorUpdateCount,
					)
				: false;
		},
	});

	// Merge each newest-page fetch into the cache. Only the first page of a
	// conversation seeds the older-history cursor — refetches of page 1 return
	// a cursor into history already loaded, which must not clobber paging.
	useEffect(() => {
		const data = transcript.data;
		if (!data) return;
		setMessages(mergeHomeMessages(cacheRef.current, data.messages));
		if (!cursorInitializedRef.current) {
			cursorInitializedRef.current = true;
			setOlderCursor(data.nextCursor ?? null);
		}
	}, [transcript.data]);

	useEffect(() => {
		if (!firstSendInFlight || !isCurrentSend(firstSendInFlight.conversationId))
			return;
		if (
			!messages.some(
				(message) =>
					message.id ===
					provisionalSendMessageId(firstSendInFlight.idempotencyKey),
			)
		)
			return;
		const target = firstSendInFlight.conversationId;
		setFirstSendInFlight(null);
		setPendingRunId(firstSendInFlight.idempotencyKey);
		unknownBootstrapKeyRef.current = null;
		setSendError(null);
		setSendErrorUnknown(false);
		recoveryRequestRef.current = null;
		saveRecoverableChatSend(
			recoveryKey,
			null,
			firstSendInFlight.idempotencyKey,
		);
		try {
			window.localStorage.removeItem(chatDraftKey(conversationId));
		} catch {
			/* Draft storage is optional. */
		}
		if (conversationId === null && cacheConversationRef.current !== target) {
			cacheConversationRef.current = target;
			dispatchProvisional({ type: "adopt", conversationId: target });
			onConversationCreated?.(target, workspaceId);
		}
	}, [
		messages,
		firstSendInFlight,
		conversationId,
		recoveryKey,
		workspaceId,
		onConversationCreated,
		dispatchProvisional,
	]);

	// The first non-empty transcript is the baseline; an output link that
	// appears after it arrived live (a create receipt) and is announced once.
	useEffect(() => {
		if (messages.length === 0) return;
		const linked = assistantLinkedOutputIds(messages);
		const known = knownOutputIdsRef.current;
		if (known === null) {
			knownOutputIdsRef.current = new Set(linked);
			return;
		}
		for (const id of linked) {
			if (known.has(id)) continue;
			known.add(id);
			onOutputCreatedRef.current?.(id);
		}
	}, [messages]);

	// Durable-wins reconciliation. `{key}:input` is exactly the id the canonical
	// read returns for the user turn, so membership in the transcript is proof
	// the durable row exists and the overlay must go — whatever state it was in.
	// This is the path that retires a bubble left in `outcome_unknown` when the
	// first attempt turns out to have been accepted after all, and it retires
	// exactly one entry because the key is the identity.
	useEffect(() => {
		if (provisional.size === 0) return;
		const durableMessageIds = new Set(messages.map((message) => message.id));
		// Retire the key with the overlay. The key is the run id
		// (execution-proposals derives runId from idempotencyKey) and the durable
		// event id is derived from it, inserted with onConflictDoNothing — so
		// reusing a key whose row already landed makes the server discard the new
		// message's content silently, with no error anywhere. Clearing on success
		// alone was not enough: an outcome-unknown send that turns out to have
		// been accepted is retired here, and the live ref would otherwise carry
		// the consumed key into the operator's next, different message.
		const activeKey = idempotencyKeyRef.current;
		if (
			activeKey !== null &&
			durableMessageIds.has(provisionalSendMessageId(activeKey))
		) {
			idempotencyKeyRef.current = null;
		}
		dispatchProvisional({ type: "reconcile", durableMessageIds });
	}, [messages, provisional.size, dispatchProvisional]);

	const loadEarlier = useCallback(async () => {
		if (!conversationId || !olderCursor || loadingEarlier) return;
		setLoadingEarlier(true);
		setLoadEarlierError(null);
		const el = scrollRef.current;
		prependAnchorRef.current = el ? el.scrollHeight - el.scrollTop : null;
		try {
			const page = await osApi.kernelRuntime.readMessages({
				conversationId,
				limit: MESSAGES_PAGE_LIMIT,
				cursor: olderCursor,
			});
			// Older history is not a fresh create: never auto-open its links.
			for (const id of assistantLinkedOutputIds(page.messages)) {
				knownOutputIdsRef.current?.add(id);
			}
			setMessages(mergeHomeMessages(cacheRef.current, page.messages));
			setOlderCursor(page.nextCursor ?? null);
		} catch (error) {
			prependAnchorRef.current = null;
			setLoadEarlierError(error);
		} finally {
			setLoadingEarlier(false);
		}
	}, [conversationId, olderCursor, loadingEarlier]);

	// Scroll maintenance: restore the pre-prepend anchor after "Load earlier",
	// otherwise follow the tail while the reader is pinned near the bottom.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const anchor = prependAnchorRef.current;
		if (anchor !== null) {
			prependAnchorRef.current = null;
			el.scrollTop = el.scrollHeight - anchor;
			return;
		}
		if (stickToBottomRef.current) {
			el.scrollTop = el.scrollHeight;
		}
		// Every source of transcript height belongs here, not just the durable
		// rows. The thread also renders provisional sends (`provisional`),
		// approval cards, and delegation rows derived from the run set — each
		// grows the column without touching `messages` or `overlays`, so a
		// pinned reader was left above the fold by their own optimistic bubble.
		// `displayMessages` replaces `messages` because it already folds the run
		// set's delegated previews.
	}, [
		displayMessages,
		provisional,
		approvalCards,
		runSet,
		pendingRunId,
		overlays,
		toolFrameCount,
		steering.data,
	]);

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const near = isNearBottom(el);
		stickToBottomRef.current = near;
		setPinnedToBottom(near);
	}, []);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		return observeScrollResize(el, () => stickToBottomRef.current);
	}, [composerOnly, conversationId]);

	const jumpToLatest = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		stickToBottomRef.current = true;
		setPinnedToBottom(true);
		el.scrollTop = el.scrollHeight;
	}, []);

	// Resolve the running indicator: once the pending run reports a terminal
	// status in the run set, pull the transcript for the assistant reply.
	useEffect(() => {
		if (!pendingRunId || !runSet) return;
		const pendingRun = runSet.runs.find((run) => run.id === pendingRunId);
		if (!pendingRun) return; // stale snapshot — keep waiting
		if (ACTIVE_RUN_STATUSES.has(pendingRun.status)) return;
		setPendingRunId(null);
		queryClient.invalidateQueries({
			queryKey: homeMessagesQueryKey(conversationId),
		});
		// A chat turn may have renamed or edited the workspace around it, or
		// the output open beside it.
		queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() });
		queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
	}, [pendingRunId, runSet, conversationId, queryClient]);

	const {
		attachments,
		preparingAttachments,
		blockedByAttachedImage,
		setAttachments,
	} = attachmentDraft;
	const {
		steer,
		cancelRun,
		steeringRunId,
		steeringRequestRef,
		setSteeringError,
	} = runControls;
	const send = useMutation({
		mutationFn: async (
			input: RecoverableChatSend & {
				enqueueMessage: ChatTransportActions["enqueueMessage"];
			},
		) => {
			const { enqueueMessage, draftContent, ...request } = input;
			void draftContent;
			const result = enqueueMessage(request);
			// Only bootstrap has no bound conversation capability yet. A timeout
			// means unknown outcome; the same-key retry never creates a second run.
			if (conversationId !== null) return result;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					result,
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(
							() => reject(new Error(RECOVERED_SEND_NOTICE)),
							FIRST_SEND_PENDING_MS,
						);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		},
		onSuccess: (output, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			if (
				output.status === "failed" &&
				!output.assistantMessage &&
				unknownBootstrapKeyRef.current === variables.idempotencyKey
			) {
				// This refusal says nothing about the earlier attempt's outcome.
				const message = output.error ?? "Tedix could not confirm the message.";
				setSendError(message);
				setSendErrorUnknown(true);
				dispatchProvisional({
					type: "unknown",
					idempotencyKey: variables.idempotencyKey,
					error: message,
				});
				return;
			}
			unknownBootstrapKeyRef.current = null;
			if (
				recoveryRequestRef.current?.idempotencyKey === variables.idempotencyKey
			) {
				recoveryRequestRef.current = null;
				saveRecoverableChatSend(recoveryKey, null, variables.idempotencyKey);
			}
			setFirstSendInFlight(null);
			if (output.status === "failed" && !output.assistantMessage) {
				// A refusal without a receipt is not-sent. A persisted failure reply
				// follows normal transcript reconciliation instead of restoring a draft.
				dispatchProvisional({
					type: "rejected",
					idempotencyKey: variables.idempotencyKey,
				});
				setDraft(variables.draftContent);
				setSendError(output.error ?? "Tedix could not accept the message.");
				return;
			}
			idempotencyKeyRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			// The durable user row now exists (`{key}:input`) and is merged below,
			// so the provisional overlay retires here rather than waiting for the
			// reconcile pass — durable always wins, never coexists.
			dispatchProvisional({
				type: "settled",
				idempotencyKey: variables.idempotencyKey,
			});
			setNotice(
				needsDelegationChoice(output)
					? "Choose which tedi should handle this: pick one next to the model, then send again."
					: null,
			);
			try {
				// The draft was stored under the key we sent from (possibly "new").
				window.localStorage.removeItem(chatDraftKey(conversationId));
			} catch {
				// storage unavailability never blocks the send
			}
			setDraft("");
			stickToBottomRef.current = true;
			// The enqueue persisted the user turn — render it from the response.
			const delivered: HomeMessage[] = [
				userMessageFromEnqueue(output, variables.content),
			];
			if (output.assistantMessage) delivered.push(output.assistantMessage);
			setMessages(mergeHomeMessages(cacheRef.current, delivered));
			if (!output.assistantMessage && output.status !== "needs_delegation") {
				setPendingRunId(output.run.id);
			}
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(output.conversationId),
			});
			if (
				conversationId === null &&
				cacheConversationRef.current !== output.conversationId
			) {
				// Keep the cache when the parent flips the route to the new id.
				cacheConversationRef.current = output.conversationId;
				dispatchProvisional({
					type: "adopt",
					conversationId: output.conversationId,
				});
				onConversationCreated?.(output.conversationId, workspaceId);
			}
		},
		onError: (error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			if (
				cacheRef.current.has(provisionalSendMessageId(variables.idempotencyKey))
			)
				return;
			// The key is always kept: Retry re-sends it, and a same-key resend is
			// exactly-once server-side.
			const message = errorMessage(error, "The send failed.");
			setSendError(error);
			// Recorded separately from the overlay because the overlay may already
			// be gone: a durable row can land before the promise rejects.
			const outcomeUnknown =
				isUnknownSendOutcome(error) ||
				unknownBootstrapKeyRef.current === variables.idempotencyKey;
			setSendErrorUnknown(outcomeUnknown);
			if (outcomeUnknown) {
				if (
					recoveryRequestRef.current?.idempotencyKey ===
					variables.idempotencyKey
				)
					unknownBootstrapKeyRef.current = variables.idempotencyKey;
				// The kernel may hold this turn. The bubble stays — as unconfirmed,
				// never as sent — and the composer stays empty so Retry re-sends that
				// message rather than letting a second draft accumulate beside it.
				dispatchProvisional({
					type: "unknown",
					idempotencyKey: variables.idempotencyKey,
					error: message,
				});
				// Nor may a reload bring the text back as a draft: the turn usually
				// did land, and the restored draft merged with the next message.
				try {
					window.localStorage.removeItem(chatDraftKey(conversationId));
				} catch {
					// storage unavailability never blocks the send
				}
				return;
			}
			setFirstSendInFlight(null);
			if (
				recoveryRequestRef.current?.idempotencyKey === variables.idempotencyKey
			) {
				recoveryRequestRef.current = null;
				saveRecoverableChatSend(recoveryKey, null, variables.idempotencyKey);
			}
			// The server answered and refused: nothing durable will ever appear, so
			// the overlay goes and the text returns to the composer.
			dispatchProvisional({
				type: "rejected",
				idempotencyKey: variables.idempotencyKey,
			});
			setDraft(variables.draftContent);
		},
		onMutate: (variables) => {
			if (!isCurrentSend(variables.conversationId) || conversationId !== null)
				return;
			const { enqueueMessage, ...request } = variables;
			void enqueueMessage;
			recoveryRequestRef.current = request;
			saveRecoverableChatSend(recoveryKey, request);
			setFirstSendInFlight({
				conversationId: variables.conversationId,
				idempotencyKey: variables.idempotencyKey,
			});
		},
		onSettled: (_output, _error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			// The composer is readOnly (never disabled) while sending, so focus is
			// normally retained — this refocus covers the cases where a transcript
			// data load or an error banner stole it mid-send.
			composerRef.current?.focus();
		},
	});

	const directRead = useMutation({
		mutationFn: (input: DirectReadRequest) =>
			osDirectReadApi.kernelRuntime.executeReadOnlyTool(input),
		onSuccess: (output, variables) => {
			setMessages(
				mergeHomeMessages(cacheRef.current, [
					output.requestMessage,
					output.receiptMessage,
				]),
			);
			setDraft("");
			setSendError(null);
			setSendErrorUnknown(false);
			idempotencyKeyRef.current = null;
			directReadRetryRef.current = null;
			try {
				window.localStorage.removeItem(chatDraftKey(variables.conversationId));
			} catch {
				// Draft persistence is best effort.
			}
			invalidateHomeTranscript(queryClient, variables.conversationId);
			setDirectReadOpen(false);
			if (conversationId === null) {
				cacheConversationRef.current = variables.conversationId;
				dispatchProvisional({
					type: "adopt",
					conversationId: variables.conversationId,
				});
				onConversationCreated?.(variables.conversationId, workspaceId);
			}
		},
		onError: (error) => {
			setSendError(error);
			setSendErrorUnknown(isUnknownSendOutcome(error));
		},
		onSettled: () => composerRef.current?.focus(),
	});

	const startDirectRead = useCallback(
		(command: DirectReadCommand) => {
			if (directRead.isPending) return;
			const targetConversationId = conversationIdForSend(
				conversationId,
				newConversationIdRef.current,
			);
			if (conversationId === null)
				newConversationIdRef.current = targetConversationId;
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			setSendError(null);
			stickToBottomRef.current = true;
			const request: DirectReadRequest = {
				...command,
				conversationId: targetConversationId,
				idempotencyKey: key,
				...(organizationId ? { organizationId } : {}),
			};
			directReadRetryRef.current = request;
			directRead.mutate(request);
		},
		[conversationId, directRead, organizationId],
	);

	/**
	 * Each composer submission gets a new key; Retry replays the original request.
	 * The draft leaves the textarea immediately —
	 * the provisional bubble now holds it. New-thread requests are saved with
	 * their key before sending, so reload restores recovery rather than a new draft.
	 */
	const startSend = useCallback(
		// `offeredWorkflowSlug` is set only by the Start button on a workflow
		// offer: that send goes to Home on its own, leaving the draft, the
		// attachments and the picked tedi as they are.
		async (content: string, offeredWorkflowSlug?: string) => {
			if (localAiUnavailable && !parseDirectReadCommand(content)) return;
			if (
				(!content.trim() && attachments.length === 0) ||
				preparingAttachments ||
				(conversationId === null && recoveryRequestRef.current !== null) ||
				send.isPending ||
				steer.isPending ||
				cancelRun.isPending ||
				directRead.isPending ||
				// Enter bypasses the disabled submit button; the gate cannot.
				blockedByAttachedImage ||
				// The conversation's tedi is not known yet; Home must not get this.
				!tediTargetKnown
			)
				return;
			const directCommand =
				attachments.length === 0 && !offeredWorkflowSlug
					? parseDirectReadCommand(content)
					: null;
			const contextualContent =
				context && includeContext && !offeredWorkflowSlug
					? encodeChatContext(context, content)
					: content;
			const targetConversationId = conversationIdForSend(
				conversationId,
				newConversationIdRef.current,
			);
			if (conversationId === null) {
				newConversationIdRef.current = targetConversationId;
			}
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			if (directCommand) {
				idempotencyKeyRef.current = null;
				startDirectRead(directCommand);
				return;
			}
			const priorSteering = steeringRequestRef.current;
			const targetRun =
				priorSteering?.content === content
					? priorSteering.runId
					: steeringRunId;
			if (targetRun && !offeredWorkflowSlug) {
				if (attachments.length) {
					setSteeringError(
						"Steering accepts text. Keep these attachments for your next message.",
					);
					return;
				}
				const request =
					priorSteering?.runId === targetRun &&
					priorSteering.content === content
						? priorSteering
						: {
								runId: targetRun,
								content,
								idempotencyKey: crypto.randomUUID(),
							};
				steeringRequestRef.current = request;
				setSteeringError(null);
				steer.mutate({ ...request, conversationId: targetConversationId });
				return;
			}
			directReadRetryRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			const provisionalAction = {
				type: "send",
				idempotencyKey: key,
				content: contextualContent,
				conversationId: targetConversationId,
				at: new Date().toISOString(),
			} as const;
			dispatchProvisional(provisionalAction);
			if (!offeredWorkflowSlug) {
				setDraft("");
				if (conversationId === null) {
					// Every new chat reads the same saved draft. The bubble holds this
					// text now; left saved, it would reappear in the next new chat.
					try {
						window.localStorage.removeItem(chatDraftKey(null));
					} catch {
						// Draft storage is optional.
					}
				}
			}
			onSendStarted?.();
			stickToBottomRef.current = true;
			send.mutate({
				enqueueMessage: transportActions.enqueueMessage,
				draftContent: content,
				content: contextualContent,
				conversationId: targetConversationId,
				idempotencyKey: key,
				...(offeredWorkflowSlug
					? { startOfferedWorkflow: offeredWorkflowSlug }
					: {
							attachments: attachments.map(({ previewUrl, ...attachment }) => {
								void previewUrl;
								return attachment;
							}),
							metadata:
								context && includeContext
									? { chatContext: context }
									: undefined,
							// A tedi that left the active roster falls back to Home.
							delegateToTediId:
								selectedTediId && selectedTediName ? selectedTediId : undefined,
						}),
				modelRef: localWorkersAi ? undefined : (selectedModelRef ?? undefined),
			});
			if (!offeredWorkflowSlug) setAttachments([]);
		},
		[
			attachments,
			preparingAttachments,
			localAiUnavailable,
			localWorkersAi,
			blockedByAttachedImage,
			context,
			conversationId,
			dispatchProvisional,
			includeContext,
			selectedModelRef,
			selectedTediId,
			selectedTediName,
			tediTargetKnown,
			directRead,
			onSendStarted,
			startDirectRead,
			steeringRunId,
			steer,
			cancelRun.isPending,
			transportActions,
			send,
			workspaceId,
		],
	);

	/** Re-send the user message before the latest answer (text and attachments,
	 * already context-encoded) as a new turn through the normal send path. */
	const regenerate = useCallback(
		(userMessage: {
			content: string;
			attachments?: HomeMessage["attachments"];
		}) => {
			if (
				conversationId === null ||
				isActive ||
				send.isPending ||
				steer.isPending ||
				cancelRun.isPending ||
				directRead.isPending ||
				!tediTargetKnown
			)
				return;
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			directReadRetryRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			dispatchProvisional({
				type: "send",
				idempotencyKey: key,
				content: userMessage.content,
				conversationId,
				at: new Date().toISOString(),
			});
			onSendStarted?.();
			stickToBottomRef.current = true;
			send.mutate({
				enqueueMessage: transportActions.enqueueMessage,
				draftContent: userMessage.content,
				content: userMessage.content,
				conversationId,
				idempotencyKey: key,
				attachments: userMessage.attachments,
				delegateToTediId:
					selectedTediId && selectedTediName ? selectedTediId : undefined,
				modelRef: localWorkersAi ? undefined : (selectedModelRef ?? undefined),
			});
		},
		[
			cancelRun.isPending,
			conversationId,
			directRead.isPending,
			dispatchProvisional,
			isActive,
			localWorkersAi,
			onSendStarted,
			selectedModelRef,
			selectedTediId,
			selectedTediName,
			send,
			steer.isPending,
			tediTargetKnown,
			transportActions.enqueueMessage,
		],
	);

	useEffect(() => {
		if (!onSendMessageReady) return;
		onSendMessageReady((content) => {
			void startSend(content);
		});
		return () => onSendMessageReady(() => {});
	}, [onSendMessageReady, startSend]);

	/** Re-send the same key with the same text — never a second message. */
	const retrySend = useCallback(() => {
		const key = idempotencyKeyRef.current;
		const request =
			send.variables ??
			(recoveryRequestRef.current
				? {
						...recoveryRequestRef.current,
						enqueueMessage: transportActions.enqueueMessage,
					}
				: null);
		if (!request || request.idempotencyKey !== key || send.isPending) return;
		setSendError(null);
		setSendErrorUnknown(false);
		dispatchProvisional({
			type: "send",
			idempotencyKey: request.idempotencyKey,
			content: request.content,
			conversationId: request.conversationId,
			at: new Date().toISOString(),
		});
		// Replay the complete request, including attachments and context. Passing
		// encoded text through startSend encodes it twice and loses attachments.
		send.mutate(request);
	}, [dispatchProvisional, send, transportActions.enqueueMessage]);

	/** Replay the exact direct-read request and key. The server's request-event
	 * insert is the execution fence, so a transport retry returns the durable
	 * receipt without invoking the provider a second time. */
	const retryDirectRead = useCallback(() => {
		const request = directReadRetryRef.current;
		if (!request || directRead.isPending) return;
		setSendError(null);
		setSendErrorUnknown(false);
		directRead.mutate(request);
	}, [directRead]);

	const updateDraft = useCallback(
		(value: string) => {
			setDraft(value);
			try {
				if (value) {
					window.localStorage.setItem(chatDraftKey(conversationId), value);
				} else {
					window.localStorage.removeItem(chatDraftKey(conversationId));
				}
			} catch {
				// draft persistence is best-effort
			}
		},
		[conversationId],
	);
	const submit = useCallback(() => {
		void startSend(draft);
	}, [draft, startSend]);

	// A first turn whose durable row has landed is sent; until the enqueue
	// answers, the only progress this thread can show is that it is working.
	const firstSendRunning =
		firstSendInFlight !== null &&
		!provisional.has(firstSendInFlight.idempotencyKey);
	const showRunning = pendingRunId !== null || isActive || firstSendRunning;
	const provisionalSends = listProvisionalSends(
		provisional,
		conversationId,
		newConversationIdRef.current,
	);
	// An overlay for this key is still on screen, so the composer must not also
	// hold the text — Retry re-sends the bubble, not a second draft.
	const sendHeldProvisionally = hasProvisionalSend(
		provisional,
		idempotencyKeyRef.current,
	);
	// The overlay is the usual evidence that an outcome is unknown, but it is
	// retired the moment the durable row lands — and the enqueue promise can
	// reject after that (the common flake shape). Without this the banner
	// claimed "Message not sent" while the message sat durably on screen, and
	// promised a held draft next to an empty composer. Classify from the error
	// itself, which stays true whichever order those two events arrive in.
	const sendOutcomeUnknown = sendHeldProvisionally || sendErrorUnknown;
	const showTranscriptSkeleton =
		conversationId !== null && transcript.isPending && messages.length === 0;
	const hasContent =
		displayMessages.length > 0 || provisionalSends.length > 0 || showRunning;
	const finishedDelegations = finishedDelegationsByMessage(
		runSet?.runs ?? [],
		displayMessages,
	);
	const liveDelegations = activeDelegations(runSet?.runs ?? []);
	// Runs a tedi started for an agent: read from the stored events of the
	// tedi's turn, so the cards are still there after a reload.
	const agentRuns = useChatAgentRuns({
		finished: finishedDelegations,
		active: liveDelegations,
		streamEvents: [...toolFramesRef.current.values()],
	});

	return (
		<div
			ref={pushVisibilityRef}
			className={
				composerOnly
					? "flex min-h-0 flex-col gap-4"
					: "flex h-full min-h-0 flex-col gap-4"
			}
		>
			{!composerOnly && conversationId !== null ? (
				// Opened by the "Chat details" icon in the conversation header,
				// which names this id in aria-controls.
				<Collapsible className="shrink-0" open={detailsOpen}>
					<CollapsibleContent id="chat-details-panel">
						<div className="flex flex-wrap items-center justify-end gap-2 pt-2">
							{detailsActions}
							<ConversationCapabilityPalette conversationId={conversationId} />
							{runSet !== undefined ? (
								<>
									<ContextUsedInspector
										runs={runSet.runs}
										workspaceId={workspaceId}
										context={context}
									/>
									<ConversationCostChip runs={runSet.runs} />
								</>
							) : null}
						</div>
					</CollapsibleContent>
				</Collapsible>
			) : null}
			{composerOnly ? null : (
				<ChatThreadTranscript
					conversationId={conversationId}
					workspaceId={workspaceId}
					context={context}
					hasContent={hasContent}
					showRunning={showRunning}
					showTranscriptSkeleton={showTranscriptSkeleton}
					displayMessages={displayMessages}
					messages={messages}
					provisionalSends={provisionalSends}
					olderCursor={olderCursor}
					loadingEarlier={loadingEarlier}
					loadEarlier={loadEarlier}
					loadEarlierError={loadEarlierError}
					transcript={transcript}
					scrollRef={scrollRef}
					handleScroll={handleScroll}
					pinnedToBottom={pinnedToBottom}
					jumpToLatest={jumpToLatest}
					updateDraft={updateDraft}
					executionLinks={executionLinks}
					runSet={runSet}
					stream={stream}
					approvals={approvals}
					runControls={runControls}
					send={send}
					regenerate={regenerate}
					startSend={startSend}
					tediNames={tediNames}
					offeredWorkflow={offeredWorkflow}
					operationalContext={operationalContext}
					agentRuns={agentRuns}
					finishedDelegations={finishedDelegations}
					liveDelegations={liveDelegations}
				/>
			)}

			{localAiUnavailable ? (
				<Alert variant="info">
					<AlertTitle>Local exploration mode</AlertTitle>
					<AlertDescription>
						{desktopDemoChatOff() ?? (
							<>
								{LOCAL_AI_UNAVAILABLE}{" "}
								<Link href="https://docs.tedix.dev/getting-started/">
									Set up local inference
								</Link>
							</>
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{steeringError ? (
				<Alert variant="destructive">
					<AlertTitle>Message kept</AlertTitle>
					<AlertDescription>{steeringError}</AlertDescription>
				</Alert>
			) : null}
			{notice ? (
				<Alert variant="info">
					<AlertTitle>Delegation choice needed</AlertTitle>
					<AlertDescription>{notice}</AlertDescription>
				</Alert>
			) : null}
			{sendError ? (
				<SendFailureBanner
					error={sendError}
					// The banner's claim is read off the same overlay the transcript
					// renders, so the two can never disagree about whether the outcome
					// is unknown.
					outcomeUnknown={sendOutcomeUnknown}
					draftHeld={sendHeldProvisionally}
					retrying={send.isPending || directRead.isPending}
					onRetry={directReadRetryRef.current ? retryDirectRead : retrySend}
				/>
			) : null}
			{firstSendInFlight && sendErrorUnknown ? (
				<Button
					size="sm"
					variant="outline"
					className="min-h-11 self-start"
					disabled={transcript.isFetching}
					onClick={() => void transcript.refetch()}
				>
					{transcript.isFetching ? "Checking status…" : "Check status"}
				</Button>
			) : null}
			{directReadOpen && blockingApprovalCards.length === 0 ? (
				<DirectReadPanel
					catalog={readOnlyCatalog}
					pending={directRead.isPending}
					onClose={() => setDirectReadOpen(false)}
					onRun={startDirectRead}
				/>
			) : null}

			{blockingApprovalCards.length > 0 && !approvalCardInView ? (
				<ApprovalInputGate
					count={blockingApprovalCards.length}
					onShow={showApprovalCard}
				/>
			) : null}
			{conversationId && !composerOnly ? (
				<ConversationWaitLines
					conversationId={conversationId}
					runActivity={`${runSet?.runs.length ?? 0}:${runSet?.activeRunIds.join(",") ?? ""}`}
				/>
			) : null}
			<ChatThreadComposer
				conversationId={conversationId}
				composerOnly={composerOnly}
				workspaceId={workspaceId}
				context={context}
				hasContent={hasContent}
				draft={draft}
				updateDraft={updateDraft}
				composerRef={composerRef}
				submit={submit}
				attachmentDraft={attachmentDraft}
				send={send}
				runControls={runControls}
				firstSendInFlight={firstSendInFlight}
				directRead={directRead}
				setDirectReadOpen={setDirectReadOpen}
				includeContext={includeContext}
				setIncludeContext={setIncludeContext}
				activeTedis={activeTedis}
				pickableTedis={pickableTedis}
				tediTargetKnown={tediTargetKnown}
				selectedTediName={selectedTediName}
				pickTedi={pickTedi}
				localWorkersAi={localWorkersAi}
				localAiUnavailable={localAiUnavailable}
				modelSelection={modelSelection}
				runSet={runSet}
			/>
		</div>
	);
}
