import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	desktopDemoChatOff,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import { useQuery } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { osApi } from "@/lib/api";
import { tedixDocsUrl } from "@/lib/public-links-config";
import {
	observeScrollResize,
	scrollToLatest,
	shouldFollowAfterScroll,
} from "@tedix/chat-transport/composer-semantics";
import { offeredWorkflowFromRuns } from "@/components/chat-cards";
import {
	listProvisionalSends,
	type ProvisionalSendAction,
	type ProvisionalSendMap,
	provisionalSendMessageId,
} from "@/lib/provisional-send";
import { useChatAgentRuns } from "@/lib/use-chat-agent-runs";
import {
	homeMessagesQueryKey,
	homeMessagesQueryOptions,
} from "@/lib/query-options/home";
import { osQueryKeys } from "@/lib/os-query-options";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
import { DirectReadPanel } from "@/components/chat-direct-read-composer";
import { ConversationWaitLines } from "@/components/chat-wait-line";
import { type DirectReadCommand } from "@/components/chat-direct-read";
import {
	type FirstSendInFlight,
	MESSAGES_PAGE_LIMIT,
	RUN_POLL_INTERVAL_MS,
	firstSendConfirmPollMs,
	shouldPollTranscript,
	transientTranscriptRetryMs,
} from "@/components/chat-polling";
import { pollingBackoff } from "@/lib/polling-backoff";
import {
	ACTIVE_RUN_STATUSES,
	activeDelegations,
	finishedDelegationsByMessage,
	applyDelegatedRunPreviews,
	chatDraftKey,
	executionLinkMessageIds,
	invalidateOnFocus,
	mergeHomeMessages,
} from "@/components/chat-transcript";
import type { useChatApprovals } from "./use-chat-approvals";
import type { useChatRunControls } from "./use-chat-run-controls";
import type { useChatStream } from "./use-chat-stream";
import {
	saveRecoverableChatSend,
	type RecoverableChatSend,
} from "./chat-send-recovery";
import { HomeMessageBox } from "./home-message-box";
import { ChatThreadTranscript } from "./chat-thread-transcript";
import type { QueryClient } from "@tanstack/react-query";
import type {
	ComponentProps,
	Dispatch,
	RefObject,
	SetStateAction,
} from "react";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";

export function useChatThreadTranscript({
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
}: {
	conversationId: string | null;
	searchMessageId: string | undefined;
	workspaceId: string | undefined;
	composerOnly: boolean;
	onConversationCreated:
		| ((conversationId: string, workspaceId?: string) => void)
		| undefined;
	onOutputCreated: ((outputId: string) => void) | undefined;
	queryClient: QueryClient;
	isCurrentSend: (target: string) => boolean;
	recoveryKey: string;
	stream: ReturnType<typeof useChatStream>;
	runControls: ReturnType<typeof useChatRunControls>;
	approvals: ReturnType<typeof useChatApprovals>;
	scrollRef: RefObject<HTMLDivElement | null>;
	stickToBottomRef: RefObject<boolean>;
	prependAnchorRef: RefObject<number | null>;
	cursorInitializedRef: RefObject<boolean>;
	knownOutputIdsRef: RefObject<Set<string> | null>;
	cacheRef: RefObject<Map<string, HomeMessage>>;
	cacheConversationRef: RefObject<string | null>;
	newConversationIdRef: RefObject<string | null>;
	idempotencyKeyRef: RefObject<string | null>;
	unknownBootstrapKeyRef: RefObject<string | null>;
	recoveryRequestRef: RefObject<RecoverableChatSend | null>;
	messages: HomeMessage[];
	setMessages: Dispatch<SetStateAction<HomeMessage[]>>;
	olderCursor: string | null | undefined;
	setOlderCursor: Dispatch<SetStateAction<string | null | undefined>>;
	loadingEarlier: boolean;
	setLoadingEarlier: Dispatch<SetStateAction<boolean>>;
	loadEarlierError: unknown;
	setLoadEarlierError: Dispatch<SetStateAction<unknown>>;
	setPinnedToBottom: Dispatch<SetStateAction<boolean>>;
	pendingRunId: string | null;
	setPendingRunId: Dispatch<SetStateAction<string | null>>;
	firstSendInFlight: FirstSendInFlight | null;
	setFirstSendInFlight: Dispatch<SetStateAction<FirstSendInFlight | null>>;
	setSendError: Dispatch<SetStateAction<unknown>>;
	setSendErrorUnknown: Dispatch<SetStateAction<boolean>>;
	provisional: ProvisionalSendMap;
	dispatchProvisional: (action: ProvisionalSendAction) => void;
}) {
	const {
		isActive,
		runSet,
		realtimeDegraded,
		overlays,
		recordRendered,
		toolFramesRef,
		toolFrameCount,
	} = stream;
	const { steering } = runControls;
	const { approvalCards } = approvals;
	const onOutputCreatedRef = useRef(onOutputCreated);
	onOutputCreatedRef.current = onOutputCreated;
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
		const cache = cacheRef.current;
		const isCurrentPage = () =>
			isCurrentSend(conversationId) && cacheRef.current === cache;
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
			if (!isCurrentPage()) return;
			// Older history is not a fresh create: never auto-open its links.
			for (const id of assistantLinkedOutputIds(page.messages)) {
				knownOutputIdsRef.current?.add(id);
			}
			setMessages(mergeHomeMessages(cache, page.messages));
			setOlderCursor(page.nextCursor ?? null);
		} catch (error) {
			if (!isCurrentPage()) return;
			prependAnchorRef.current = null;
			setLoadEarlierError(error);
		} finally {
			if (isCurrentPage()) setLoadingEarlier(false);
		}
	}, [conversationId, olderCursor, loadingEarlier, isCurrentSend]);

	const visibleSearchMatch = displayMessages.some(
		(message) => message.id === searchMessageId,
	);
	useEffect(() => {
		if (
			searchMessageId &&
			!visibleSearchMatch &&
			olderCursor &&
			!loadEarlierError
		)
			void loadEarlier();
	}, [
		searchMessageId,
		visibleSearchMatch,
		olderCursor,
		loadEarlierError,
		loadEarlier,
	]);

	const followPosition = useRef(0);
	// Scroll maintenance: restore the pre-prepend anchor after "Load earlier",
	// otherwise follow the tail while the reader is pinned near the bottom.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const anchor = prependAnchorRef.current;
		if (anchor !== null) {
			prependAnchorRef.current = null;
			el.scrollTop = el.scrollHeight - anchor;
			followPosition.current = el.scrollTop;
			return;
		}
		if (stickToBottomRef.current) {
			scrollToLatest(el, followPosition);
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

	useLayoutEffect(() => {
		if (!searchMessageId || !visibleSearchMatch) return;
		const row = scrollRef.current?.querySelector("[data-chat-search-match]");
		if (!row) return;
		stickToBottomRef.current = false;
		setPinnedToBottom(false);
		row.scrollIntoView({ block: "center", inline: "nearest" });
	}, [
		conversationId,
		searchMessageId,
		visibleSearchMatch,
		scrollRef,
		stickToBottomRef,
		setPinnedToBottom,
	]);

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const near = shouldFollowAfterScroll(
			el,
			stickToBottomRef.current,
			followPosition.current,
		);
		if (near) followPosition.current = el.scrollTop;
		stickToBottomRef.current = near;
		setPinnedToBottom(near);
	}, []);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		// The reading column grows when a card loads; the viewport may not resize.
		return observeScrollResize(el, () => stickToBottomRef.current, {
			content: el.firstElementChild,
			position: followPosition,
		});
	}, [composerOnly, conversationId]);

	const jumpToLatest = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		stickToBottomRef.current = true;
		setPinnedToBottom(true);
		scrollToLatest(el, followPosition);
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

	return {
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
	};
}

export function ChatThreadBody({
	conversationId,
	composerOnly,
	runSet,
	transcriptProps,
	composerProps,
	localAiUnavailable,
	showDirectRead,
	readOnlyCatalog,
	directRead,
	setDirectReadOpen,
	startDirectRead,
	children,
}: {
	conversationId: string | null;
	composerOnly: boolean;
	runSet: HomeRunSet | undefined;
	transcriptProps: ComponentProps<typeof ChatThreadTranscript>;
	composerProps: ComponentProps<typeof HomeMessageBox>;
	localAiUnavailable: boolean;
	showDirectRead: boolean;
	readOnlyCatalog: ComponentProps<typeof DirectReadPanel>["catalog"];
	directRead: { isPending: boolean };
	setDirectReadOpen: Dispatch<SetStateAction<boolean>>;
	startDirectRead: (command: DirectReadCommand) => void;
	children?: ReactNode;
}) {
	return (
		<>
			{composerOnly ? null : <ChatThreadTranscript {...transcriptProps} />}

			{localAiUnavailable ? (
				<Alert variant="info">
					<AlertTitle>Local exploration mode</AlertTitle>
					<AlertDescription>
						{desktopDemoChatOff() ?? (
							<>
								{LOCAL_AI_UNAVAILABLE}{" "}
								<Link href={tedixDocsUrl("/getting-started/")}>
									Set up local inference
								</Link>
							</>
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{children}
			{showDirectRead ? (
				<DirectReadPanel
					catalog={readOnlyCatalog}
					pending={directRead.isPending}
					onClose={() => setDirectReadOpen(false)}
					onRun={startDirectRead}
				/>
			) : null}
			{conversationId && !composerOnly ? (
				<ConversationWaitLines
					conversationId={conversationId}
					runActivity={`${runSet?.runs.length ?? 0}:${runSet?.activeRunIds.join(",") ?? ""}`}
				/>
			) : null}
			<HomeMessageBox {...composerProps} />
		</>
	);
}
