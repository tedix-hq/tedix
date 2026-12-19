import { useMutation, type QueryClient } from "@tanstack/react-query";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type RefObject,
} from "react";
import { approvalsForAuthority } from "@/components/chat-approval-authority";
import type { ApprovalCardData } from "@/components/chat-approval-data";
import { approvalsFromRunSet } from "@/components/chat-approvals-from-run-set";
import type { ChatTransportActions } from "@/lib/use-chat-transport";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";
import {
	homeMessagesQueryKey,
	homeRunSetQueryKey,
} from "@/lib/query-options/home";
import { osQueryKeys } from "@/lib/os-query-options";

/**
 * A pending approval needs one canonical re-read whenever its stream becomes
 * usable. That includes `idle` -> `open` when the shared stream was already
 * established before this conversation mounted: React Query may have retained
 * a run set from an earlier visit, and the approval may have been resolved
 * externally while that cached query was inactive.
 */
export function shouldReconcileApprovalsOnStreamOpen(
	previous: ConversationStreamStatus,
	next: ConversationStreamStatus,
): boolean {
	return next === "open" && previous !== "open";
}

/** A card the operator is still being asked to decide — expiry is terminal. */
function isUnresolvedApprovalCard(card: ApprovalCardData): boolean {
	return card.expired !== true;
}

/**
 * Reconnect reconciliation. The durable event stream is live-only for state
 * the client did not fold itself: an approval resolved by another tab, the
 * CLI, or an approval rule while this connection was down publishes exactly
 * one `approval.resolved`, and a card that missed it renders "pending"
 * forever between canonical reconciliation ticks. An ordinary reconnect also
 * refreshes immediately instead of waiting for that backstop, querying current
 * state after the subscription reconnects.
 *
 * Bounded on purpose. It refetches the one run set — the batched join that
 * already carries the authoritative state of every card on screen
 * (`approvalsFromRunSet`) — and never the transcript, per-card reads, or run
 * event history. It is skipped entirely when nothing is pending, so a
 * reconnect on a quiet conversation costs no read at all.
 */
export function reconcileApprovalsAfterReconnect(
	queryClient: Pick<QueryClient, "invalidateQueries">,
	conversationId: string | null,
	approvals: readonly ApprovalCardData[],
): boolean {
	if (conversationId === null) return false;
	if (!approvals.some(isUnresolvedApprovalCard)) return false;
	queryClient.invalidateQueries({
		queryKey: homeRunSetQueryKey(conversationId),
	});
	return true;
}

export function isBlockingApprovalCard(card: ApprovalCardData): boolean {
	return (
		card.expired !== true &&
		(card.decisionMode ?? "approve_or_reject") === "approve_or_reject"
	);
}

/** Selects one exact-scope approval for the in-memory session allowance. */
export function nextSessionAutoApproval(
	cards: readonly ApprovalCardData[],
	allowedScopes: ReadonlySet<string>,
	attemptedApprovalIds: ReadonlySet<string>,
): ApprovalCardData | null {
	return (
		cards.find(
			(card) =>
				isBlockingApprovalCard(card) &&
				card.sessionScopeKey !== undefined &&
				allowedScopes.has(card.sessionScopeKey) &&
				!attemptedApprovalIds.has(card.approvalId),
		) ?? null
	);
}

/** Approval cards a person can still answer; expired ones need no banner. */
const PENDING_APPROVAL_CARD_SELECTOR =
	'[data-slot="approval-card"]:not([data-approval-status="expired"])';

export function useChatApprovals({
	conversationId,
	runSet,
	authority,
	scrollRef,
	composerOnly,
	conversationStreamStatus,
	queryClient,
	transportActions,
}: {
	conversationId: string | null;
	runSet: HomeRunSet | undefined;
	authority: Parameters<typeof approvalsForAuthority>[1];
	scrollRef: RefObject<HTMLDivElement | null>;
	composerOnly: boolean;
	conversationStreamStatus: ConversationStreamStatus;
	queryClient: QueryClient;
	transportActions: ChatTransportActions;
}) {
	// Cards already on screen for a target the operator just allowed are
	// approved from this set; the kernel reads the stored decision for later
	// turns, so a reload loses nothing.
	const alwaysApproveScopesRef = useRef(new Set<string>());
	const autoApprovalAttemptedRef = useRef(new Set<string>());
	const approvalCards = useMemo(
		() =>
			approvalsForAuthority(
				runSet ? approvalsFromRunSet(runSet) : [],
				authority,
			),
		[runSet, authority],
	);
	const blockingApprovalCards = approvalCards.filter(isBlockingApprovalCard);

	// The approval card is the one place to decide. The banner above the
	// composer only appears while every pending card is scrolled out of view.
	const [approvalCardInView, setApprovalCardInView] = useState(false);
	useEffect(() => {
		const root = scrollRef.current;
		if (
			!root ||
			approvalCards.length === 0 ||
			typeof IntersectionObserver === "undefined"
		) {
			setApprovalCardInView(false);
			return;
		}
		const cards = root.querySelectorAll(PENDING_APPROVAL_CARD_SELECTOR);
		if (cards.length === 0) {
			setApprovalCardInView(false);
			return;
		}
		const visible = new Set<Element>();
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (entry.isIntersecting) visible.add(entry.target);
					else visible.delete(entry.target);
				}
				setApprovalCardInView(visible.size > 0);
			},
			{ root, threshold: 0.4 },
		);
		for (const card of cards) observer.observe(card);
		return () => observer.disconnect();
	}, [approvalCards, composerOnly]);
	const showApprovalCard = useCallback(() => {
		scrollRef.current
			?.querySelector(PENDING_APPROVAL_CARD_SELECTOR)
			?.scrollIntoView({ block: "center", behavior: "smooth" });
	}, []);
	// Reconnect reconciliation: a resolution that landed while this connection
	// was down is not on the resumed stream, so a card still rendered pending
	// when the lane comes back re-reads the run set once. See
	// `reconcileApprovalsAfterReconnect` for why this is bounded to that one
	// query and skipped when nothing is pending.
	//
	// It reads this conversation'S stream status, not the shell's aggregate.
	// `useRealtimeSurface().status` is worst-first across every live entry, so
	// one unrelated capability sitting in `connecting` holds the aggregate off
	// `open` and the reconnect transition this effect waits for never fires —
	// leaving the stale approval card the reconcile exists to refresh. The
	// transport hook already owns the per-conversation lease and publishes its
	// exact status, which is the one that describes the cards on screen.
	const previousRealtimeStatusRef = useRef<ConversationStreamStatus>("idle");
	// Read inside the effect so the reconcile sees the current cards without
	// re-running on every run-set refresh.
	const approvalCardsRef = useRef(approvalCards);
	approvalCardsRef.current = approvalCards;
	useEffect(() => {
		const previous = previousRealtimeStatusRef.current;
		previousRealtimeStatusRef.current = conversationStreamStatus;
		if (
			!shouldReconcileApprovalsOnStreamOpen(previous, conversationStreamStatus)
		)
			return;
		reconcileApprovalsAfterReconnect(
			queryClient,
			conversationId,
			approvalCardsRef.current,
		);
	}, [conversationStreamStatus, conversationId, queryClient]);
	const [approvalError, setApprovalError] = useState<unknown>(null);
	const respondApproval = useMutation({
		mutationFn: (input: {
			runId: string;
			decision: "approve" | "reject";
			delegateRecommendation?: boolean;
			rememberForSession?: boolean;
		}) => transportActions.respondApproval(input),
		onMutate: () => setApprovalError(null),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
			queryClient.invalidateQueries({
				queryKey: homeMessagesQueryKey(conversationId),
			});
			// An approved write may have renamed or edited the workspace or an
			// output open beside the chat.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.workspaces() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
		},
		onError: (error) => {
			setApprovalError(error);
			void queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(conversationId),
			});
		},
	});
	const alwaysApprove = useCallback(
		(approvalId: string, scopeKey: string) => {
			const card = approvalCards.find(
				(candidate) => candidate.approvalId === approvalId,
			);
			if (!card || respondApproval.isPending) return;
			alwaysApproveScopesRef.current.add(scopeKey);
			autoApprovalAttemptedRef.current.add(approvalId);
			// The server keeps this decision for the rest of the conversation;
			// the in-memory set only covers cards already on screen.
			respondApproval.mutate({
				runId: card.runId,
				decision: "approve",
				rememberForSession: true,
			});
		},
		[approvalCards, respondApproval],
	);
	useEffect(() => {
		const liveIds = new Set(approvalCards.map((card) => card.approvalId));
		for (const approvalId of autoApprovalAttemptedRef.current) {
			if (!liveIds.has(approvalId)) {
				autoApprovalAttemptedRef.current.delete(approvalId);
			}
		}
		if (respondApproval.isPending) return;
		const card = nextSessionAutoApproval(
			approvalCards,
			alwaysApproveScopesRef.current,
			autoApprovalAttemptedRef.current,
		);
		if (!card) return;
		autoApprovalAttemptedRef.current.add(card.approvalId);
		respondApproval.mutate({ runId: card.runId, decision: "approve" });
	}, [approvalCards, respondApproval]);
	return {
		approvalCards,
		blockingApprovalCards,
		approvalCardInView,
		showApprovalCard,
		approvalError,
		respondApproval,
		alwaysApprove,
	};
}
