import type { WorkspaceUnreadAnchor } from "@tedix/api-contract/schemas/workspace-unread";
import {
	isNearBottom,
	observeScrollResize,
	scrollToLatest,
	shouldFollowAfterScroll,
} from "@tedix/chat-transport/composer-semantics";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { whenIdle } from "@/lib/when-idle";

export type CaughtUpChat = { workspaceId: string; conversationId: string };

type ThreadPosition = {
	top: number;
	turnId?: string;
	offset?: number;
	/** How many turns were above that row, drawn or not. */
	turnsAbove?: number;
};

// Missing entries follow the end, including when a new conversation opens.
const POSITIONS_KEY = "tedix.workspace-chat.positions";
const threadPositions = readPositions();

/** A reload returns to the row the person was reading. */
function readPositions(): Map<string, ThreadPosition> {
	try {
		return new Map(
			JSON.parse(sessionStorage.getItem(POSITIONS_KEY) ?? "[]") as [
				string,
				ThreadPosition,
			][],
		);
	} catch {
		return new Map();
	}
}

if (typeof window !== "undefined")
	window.addEventListener("pagehide", () => {
		try {
			sessionStorage.setItem(
				POSITIONS_KEY,
				JSON.stringify([...threadPositions]),
			);
		} catch {
			// Without storage the chat opens at its latest message.
		}
	});

/** Turns a chat draws first: formatting more delays the first message. */
const OPENING_TURNS = 2;

/** Turns drawn in quiet moments after that, ready for scrolling up. */
const READY_TURNS = 30;
const READY_TURNS_STEP = 2;

/** Turns added each time the person nears the top. */
const DRAWN_TURNS_PAGE = 10;
const LATEST_THRESHOLD = 48;

export function useWorkspaceChatScroll({
	workspaceId,
	conversationId,
	catchingUp,
	remembered,
	turnCount,
	visibleTurnCount,
	pendingId,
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
}: {
	workspaceId: string;
	conversationId: string | null;
	catchingUp: boolean;
	/** The turns are from an earlier visit; only newer ones are still to come. */
	remembered: boolean;
	turnCount: number;
	visibleTurnCount: number;
	pendingId?: string;
	firstUnread?: WorkspaceUnreadAnchor;
	unreadIndex: number;
	chatApproval?: string;
	approvalIndex: number;
	searchMessageId?: string;
	searchIndex: number;
	hasEarlier: boolean;
	sendConnectionOpen: boolean;
	seen: ReadonlySet<number>;
	onLoadEarlier: () => void;
	onCaughtUp?: (chat: CaughtUpChat | null) => void;
}) {
	const scroller = useRef<HTMLDivElement | null>(null);
	const stick = useRef(true);
	const followPosition = useRef(0);
	const [atLatest, setAtLatest] = useState(true);
	const threadKey = JSON.stringify([workspaceId, conversationId]);
	const positioned = useRef<HTMLDivElement | null>(null);
	const lastPendingId = useRef<string | undefined>(undefined);
	// The thread this pane has drawn. Until a thread's saved messages have all
	// arrived, it shows one loading state; then it draws them in one go, already
	// at the latest message, instead of growing and scrolling batch by batch.
	// A reconnect later keeps the drawn thread on screen.
	const [shownKey, setShownKey] = useState<string | null>(null);
	const incomplete = catchingUp && !remembered;
	const holding = incomplete && shownKey !== threadKey;
	const loading = holding || (catchingUp && turnCount === 0);
	// A long chat draws only its newest turns first, or those from the row the
	// person left it at. Older ones follow in quiet moments and on scrolling up.
	const [drawn, setDrawn] = useState<{ key: string; count: number }>();
	const drawnCount =
		drawn?.key === threadKey
			? drawn.count
			: Math.max(
					OPENING_TURNS,
					visibleTurnCount -
						(threadPositions.get(threadKey)?.turnsAbove ?? visibleTurnCount),
				);
	const firstDrawn = Math.max(0, visibleTurnCount - drawnCount);
	const unreadDivider = useRef<HTMLDivElement>(null);
	const [messageJump, setMessageJump] = useState<{
		key: string;
		turnId: string;
	}>();
	const [jump, setJump] = useState<{ target: WorkspaceUnreadAnchor }>();
	const requestedBefore = useRef<{ key: string; before: number } | null>(null);
	const [openedTarget, setOpenedTarget] = useState<string>();
	const approvalKey = chatApproval
		? JSON.stringify([threadKey, "approval", chatApproval])
		: undefined;
	const targetKey = searchMessageId
		? JSON.stringify([threadKey, "search", searchMessageId])
		: approvalKey;
	const openingTarget = targetKey !== undefined && openedTarget !== targetKey;
	const keepPlace = useRef<{ turnId: string; offset: number } | null>(null);
	const drawEarlier = (node: HTMLDivElement, turns = DRAWN_TURNS_PAGE) => {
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
		setDrawn({ key: threadKey, count: drawnCount + turns });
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
		if (opening && incomplete) return;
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
		if (stick.current) scrollToLatest(node, followPosition);
		if (!incomplete && shownKey !== threadKey) setShownKey(threadKey);
	});
	// Short turns may not fill the screen: add more before paint, so none
	// arrive above the first message later and push it down.
	useLayoutEffect(() => {
		const node = scroller.current;
		if (node && !loading && node.scrollHeight < 1.5 * node.clientHeight)
			drawEarlier(node, OPENING_TURNS);
	}, [firstDrawn, loading, threadKey]);
	useEffect(() => {
		if (loading || !atLatest || !firstDrawn || drawnCount >= READY_TURNS)
			return;
		return whenIdle(() => {
			const node = scroller.current;
			if (node && stick.current) drawEarlier(node, READY_TURNS_STEP);
		});
	}, [firstDrawn, loading, threadKey, atLatest]);
	useLayoutEffect(() => {
		if (!messageJump) return;
		const node = scroller.current;
		if (node && messageJump.key === threadKey) {
			const row = node.querySelector(
				`[data-chat-turn-id="${CSS.escape(messageJump.turnId)}"]`,
			);
			if (row) {
				node.scrollTop +=
					row.getBoundingClientRect().top -
					node.getBoundingClientRect().top -
					16;
				stick.current = isNearBottom(node, LATEST_THRESHOLD);
				followPosition.current = node.scrollTop;
				setAtLatest(stick.current);
			}
		}
		setMessageJump(undefined);
	});
	useLayoutEffect(() => {
		if (!targetKey && openedTarget) setOpenedTarget(undefined);
		const jumpToDivider = jump && jump.target === firstUnread;
		if ((!openingTarget && !jumpToDivider) || loading) return;
		const targetIndex = openingTarget
			? searchMessageId
				? searchIndex
				: approvalIndex
			: unreadIndex;
		if (targetIndex < 0) {
			if (openingTarget && !hasEarlier && sendConnectionOpen)
				setOpenedTarget(targetKey);
			if (!hasEarlier || !sendConnectionOpen) return;
			// Ask for one page per cursor, even when it contains no new turns.
			let before = Infinity;
			for (const seq of seen) before = Math.min(before, seq);
			const key = targetKey ?? threadKey;
			if (
				before !== Infinity &&
				(requestedBefore.current?.key !== key ||
					requestedBefore.current.before !== before)
			) {
				requestedBefore.current = { key, before };
				onLoadEarlier();
			}
			return;
		}
		if (targetIndex < firstDrawn) {
			setDrawn({ key: threadKey, count: visibleTurnCount - targetIndex });
			return;
		}
		const node = scroller.current;
		const target = openingTarget
			? searchMessageId
				? node?.querySelector<HTMLElement>("[data-chat-search-match]")
				: document.getElementById(`approval-${chatApproval}`)
			: unreadDivider.current;
		if (!node || !target || !node.contains(target)) return;
		node.scrollTop +=
			target.getBoundingClientRect().top - node.getBoundingClientRect().top;
		stick.current = isNearBottom(node, LATEST_THRESHOLD);
		followPosition.current = node.scrollTop;
		setAtLatest(stick.current);
		target.focus({ preventScroll: true });
		if (openingTarget) setOpenedTarget(targetKey);
		setJump(undefined);
	});
	// Pictures loading and markdown reflowing change the height after render;
	// keep a thread that was at the bottom there.
	useEffect(() => {
		const node = scroller.current;
		if (!node) return;
		const stopResize = observeScrollResize(node, () => stick.current, {
			position: followPosition,
		});
		let observer: ResizeObserver | undefined;
		let mutations: MutationObserver | undefined;
		if (typeof ResizeObserver !== "undefined") {
			const watched = new Set<Element>();
			observer = new ResizeObserver(() => {
				if (stick.current) scrollToLatest(node, followPosition);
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
		!jump &&
		!openingTarget;
	const reportCaughtUp = useRef(onCaughtUp);
	reportCaughtUp.current = onCaughtUp;
	useEffect(() => {
		if (!caughtUp || conversationId === null) return;
		reportCaughtUp.current?.({ workspaceId, conversationId });
		return () => reportCaughtUp.current?.(null);
	}, [caughtUp, conversationId, workspaceId]);

	const revealTurn = (index: number) => {
		stick.current = false;
		setAtLatest(false);
		if (index < firstDrawn)
			setDrawn({ key: threadKey, count: visibleTurnCount - index });
	};

	const jumpToUnread = (target: WorkspaceUnreadAnchor) => {
		requestedBefore.current = null;
		setJump({ target });
	};

	const jumpToMessage = (index: number, turnId: string) => {
		revealTurn(index);
		setMessageJump({ key: threadKey, turnId });
	};

	const onScroll = (node: HTMLDivElement) => {
		if (positioned.current !== node) return;
		stick.current = shouldFollowAfterScroll(
			node,
			stick.current,
			followPosition.current,
			LATEST_THRESHOLD,
		);
		if (stick.current) followPosition.current = node.scrollTop;
		setAtLatest(stick.current);
		if (node.scrollTop < 400) drawEarlier(node);
		if (stick.current) {
			threadPositions.delete(threadKey);
		} else {
			const top = node.getBoundingClientRect().top;
			const rows = Array.from(node.querySelectorAll("[data-chat-turn-id]"));
			const index = rows.findIndex(
				(element) => element.getBoundingClientRect().bottom > top,
			);
			const row = rows[index];
			threadPositions.set(threadKey, {
				top: node.scrollTop,
				turnId: row?.getAttribute("data-chat-turn-id") ?? undefined,
				offset: row ? top - row.getBoundingClientRect().top : undefined,
				turnsAbove: row ? firstDrawn + index : undefined,
			});
		}
	};

	return {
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
	};
}
