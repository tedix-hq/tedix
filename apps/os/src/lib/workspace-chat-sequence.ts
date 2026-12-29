/**
 * Sequence tracking for a workspace chat client: the resume cursor, paged
 * replay, loading earlier history and folding ledger events.
 */

import {
	type WorkspaceChatCore,
	publish,
	publishOpening,
	scheduleRender,
	send,
} from "./workspace-chat-core";
import type {
	WorkspaceChatLedgerEvent,
	WorkspaceChatServerMessage,
} from "./workspace-chat-protocol";
import {
	initialWorkspaceChatState,
	setHasEarlier,
	type WorkspaceChatState,
} from "./workspace-chat-state";
import {
	applyWorkspaceChatEvent,
	applyWorkspaceChatEvents,
} from "./workspace-chat-turn-events";

export function resumeCursor(core: WorkspaceChatCore): number | null {
	return core.selecting ? null : (core.replayCursor ?? core.state.cursor);
}

export function lowestSeq(state: WorkspaceChatState): number | null {
	let lowest: number | null = null;
	for (const seq of state.seen) {
		if (lowest === null || seq < lowest) lowest = seq;
	}
	return lowest;
}

export function loadEarlier(core: WorkspaceChatCore): void {
	if (!core.conversationId) return;
	const lowest = lowestSeq(core.state);
	if (lowest === null) return;
	send(core, {
		type: "read_ledger",
		conversationId: core.conversationId,
		before: lowest,
		limit: core.historyPage,
	});
}

export function notifyOutputChanges(
	core: WorkspaceChatCore,
	events: readonly WorkspaceChatLedgerEvent[],
) {
	for (const event of events) {
		// An approved write lands after its step has finished.
		if (
			event.conversationId === core.conversationId &&
			event.type === "approval.executed" &&
			event.status === "applied"
		)
			core.options.onOutputChanged?.();
		if (
			event.conversationId !== core.conversationId ||
			event.type !== "step.finished"
		)
			continue;
		const key = `${event.turnId}:${event.stepId}`;
		if ((core.completedSteps.get(key)?.seq ?? -1) < event.seq)
			core.completedSteps.set(key, event);
	}
	for (const [key, event] of core.completedSteps) {
		if (event.status !== "ok" || core.notifiedOutputSteps.has(key)) continue;
		const step = core.state.turns
			.find((turn) => turn.turnId === event.turnId)
			?.steps.find((item) => item.stepId === event.stepId);
		if (
			step?.kind === "write" &&
			[
				"outputs.",
				"documents.",
				"sheets.",
				"presentations.",
				"apps.",
				"settings.",
			].some((prefix) => step.tool?.startsWith(prefix))
		) {
			core.notifiedOutputSteps.add(key);
			core.options.onOutputChanged?.(step.tool);
		}
	}
}

export function handleLedgerEvent(
	core: WorkspaceChatCore,
	message: WorkspaceChatLedgerEvent,
): void {
	// sendTurn persists and broadcasts before turn.accepted names the draft.
	if (core.conversationId === null && core.state.pendingSend)
		core.draftEvents.push(message);
	const next = applyWorkspaceChatEvent(core.state, message);
	if (next !== core.state) {
		core.state = next;
		notifyOutputChanges(core, [message]);
		if (message.type === "assistant.delta") scheduleRender(core);
		else publish(core);
	}
}

export function handleCaughtUp(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "caught_up" }>,
): void {
	if (message.conversationId !== core.conversationId) return;
	core.replayCursor = null;
	core.selecting = false;
	core.remembered = false;
	core.catchingUp = false;
	publish(core);
}

export function handleReplayMore(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "replay.more" }>,
): void {
	if (message.conversationId !== core.conversationId) return;
	core.replayCursor = message.cursor;
	send(core, {
		type: "subscribe",
		conversationId: core.conversationId,
		cursor: message.cursor,
	});
}

export function handleLedgerPage(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "ledger.page" }>,
): void {
	if (message.conversationId !== core.conversationId) return;
	core.state = setHasEarlier(
		applyWorkspaceChatEvents(core.state, message.events),
		message.hasMore,
	);
	notifyOutputChanges(core, message.events);
	publishOpening(core);
}

/** The object's ledger is shorter than what this tab folded: start over. */
export function resetForShorterLedger(core: WorkspaceChatCore): void {
	core.state = {
		...initialWorkspaceChatState(core.conversationId),
		pendingSend: core.state.pendingSend,
	};
	core.draftEvents = [];
	core.completedSteps.clear();
	core.notifiedOutputSteps.clear();
	core.replayCursor = null;
	core.remembered = false;
	core.catchingUp = true;
	send(core, {
		type: "subscribe",
		conversationId: core.conversationId,
		cursor: null,
	});
}

/** What the workspace's chats share, so a switch between them keeps it. */
const ofWorkspace = (state: WorkspaceChatState) => ({
	conversations: state.conversations,
	conversationsLoaded: state.conversationsLoaded,
	models: state.models,
	viewerId: state.viewerId,
});

/**
 * The connection ended before the object confirmed a kept chat. It may have
 * refused it, so nothing of it stays on screen.
 */
export function forgetRemembered(core: WorkspaceChatCore): void {
	if (!core.remembered) return;
	core.remembered = false;
	core.replayCursor = null;
	core.state = {
		...initialWorkspaceChatState(core.conversationId),
		...ofWorkspace(core.state),
	};
}

/** Follow another conversation on the same socket; the caller has subscribed. */
export function resetForSelection(
	core: WorkspaceChatCore,
	nextId: string | null,
	kept: WorkspaceChatState | null,
): void {
	core.conversationId = nextId;
	core.stopping = null;
	core.remembered = kept !== null;
	core.state = {
		...(kept ?? initialWorkspaceChatState(nextId)),
		...ofWorkspace(core.state),
	};
	core.draftEvents = [];
	core.completedSteps.clear();
	core.notifiedOutputSteps.clear();
	core.replayCursor = null;
	core.selecting = true;
	core.catchingUp = true;
}
