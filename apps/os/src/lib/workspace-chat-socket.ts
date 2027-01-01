/**
 * The socket of a workspace chat client: connecting, the reconnect ladder,
 * liveness checks and routing of incoming frames.
 */

import { asRecord } from "@tedix/api-contract/utils/is-record";
import { nextBackoffDelayMs } from "./conversation-stream";
import type { SocketLike } from "./workspace-chat-client";
import {
	type WorkspaceChatCore,
	publish,
	publishOpening,
	send,
	setConnection,
} from "./workspace-chat-core";
import {
	isLedgerEvent,
	parseWorkspaceChatServerMessage,
} from "./workspace-chat-frames";
import type { WorkspaceChatServerMessage } from "./workspace-chat-protocol";
import {
	forgetRemembered,
	handleCaughtUp,
	handleLedgerEvent,
	handleLedgerPage,
	handleReplayMore,
	resetForSelection,
	resetForShorterLedger,
	resumeCursor,
} from "./workspace-chat-sequence";
import {
	abandonRuns,
	handleApprovalsDecided,
	handleServerError,
	handleStagedOutput,
	handleTurnAccepted,
} from "./workspace-chat-sends";
import { keepChat, takeKeptChat } from "./workspace-chat-memory";
import { setWaitingApprovals } from "./workspace-chat-approval-events";
import { removeConversation, setConversations } from "./workspace-chat-state";
import { setWorkspaceUsage } from "./workspace-chat-usage";

const WORKSPACE_CHAT_LIVENESS_IDLE_MS = 30_000;
const WORKSPACE_CHAT_PONG_TIMEOUT_MS = 10_000;
const LEAVING_LIMIT_MS = 10 * 60_000;

function clearTimers(core: WorkspaceChatCore): void {
	for (const handle of [core.helloTimer, core.livenessTimer, core.pongTimer]) {
		if (handle !== null) core.clearTimeoutFn(handle);
	}
	core.helloTimer = core.livenessTimer = core.pongTimer = null;
}

function armLiveness(core: WorkspaceChatCore): void {
	if (core.livenessTimer !== null) core.clearTimeoutFn(core.livenessTimer);
	if (core.pongTimer !== null) {
		core.clearTimeoutFn(core.pongTimer);
		core.pongTimer = null;
	}
	core.livenessTimer = core.setTimeoutFn(() => {
		core.livenessTimer = null;
		if (!send(core, { type: "ping" })) return;
		core.pongTimer = core.setTimeoutFn(() => {
			core.pongTimer = null;
			dropSocket(core, "silent");
		}, WORKSPACE_CHAT_PONG_TIMEOUT_MS);
	}, WORKSPACE_CHAT_LIVENESS_IDLE_MS);
}

export function dropSocket(core: WorkspaceChatCore, reason: string): void {
	const current = core.socket;
	core.socket = null;
	core.state = { ...core.state, browserView: undefined };
	forgetRemembered(core);
	clearTimers(core);
	abandonRuns(core);
	if (current) {
		current.onopen =
			current.onmessage =
			current.onclose =
			current.onerror =
				null;
		try {
			current.close(4000, reason);
		} catch {
			// Already gone.
		}
	}
	scheduleReconnect(core);
}

/** True/false when the Worker answered, null when the probe itself failed. */
async function probeLane(core: WorkspaceChatCore): Promise<boolean | null> {
	try {
		const response = await core.fetchFn(core.url.replace(/^ws/, "http"));
		if (!response.ok) return null;
		const available = asRecord(await response.json())?.available;
		return typeof available === "boolean" ? available : null;
	} catch {
		return null;
	}
}

function scheduleReconnect(core: WorkspaceChatCore): void {
	if (core.closed) return;
	// A connection that lived a while earns an instant retry (reference
	// runtime); only repeated failures climb the ladder.
	const livedLong = core.openedAt > 0 && core.nowFn() - core.openedAt > 5_000;
	if (livedLong) core.attempt = 0;
	core.openedAt = 0;
	const delay =
		core.attempt === 0 && livedLong
			? 0
			: nextBackoffDelayMs(core.attempt, core.randomFn);
	core.attempt += 1;
	setConnection(core, {
		phase: "reconnecting",
		attempt: core.attempt,
		nextTryAt: core.nowFn() + delay,
	});
	core.retryTimer = core.setTimeoutFn(() => {
		core.retryTimer = null;
		establish(core);
	}, delay);
}

export function establish(core: WorkspaceChatCore): void {
	if (core.closed) return;
	if (core.connection.phase !== "reconnecting")
		setConnection(core, { phase: "connecting", attempt: core.attempt });
	const from = resumeCursor(core);
	let candidate: SocketLike;
	try {
		// The cursor, or the chat to open, rides on the URL too, so the object
		// can start sending before the first frame arrives.
		const query = `?conversation=${encodeURIComponent(core.conversationId ?? "")}${from === null ? "" : `&after=${from}`}`;
		candidate = core.createSocket(core.url + query);
	} catch {
		scheduleReconnect(core);
		return;
	}
	core.socket = candidate;
	core.catchingUp = true;
	core.sawOpen = false;
	candidate.onopen = () => {
		if (core.socket !== candidate) return;
		core.sawOpen = true;
		// Subscribe before anything else, so no frame falls into a gap.
		send(core, {
			type: "subscribe",
			conversationId: core.conversationId,
			cursor: from,
		});
		expectHello(core, candidate);
	};
	candidate.onmessage = (event) => {
		if (core.socket !== candidate) return;
		const message = parseWorkspaceChatServerMessage(event.data);
		if (!message) return;
		handle(core, message);
		if (core.leaving && !core.outbox.size) close(core);
	};
	candidate.onclose = () => {
		if (core.socket !== candidate) return;
		core.socket = null;
		core.state = { ...core.state, browserView: undefined };
		forgetRemembered(core);
		clearTimers(core);
		abandonRuns(core);
		if (!core.sawOpen && core.connection.phase !== "open") {
			// Failed before the handshake: ask the Worker whether this origin
			// has an object lane at all before climbing the ladder.
			void probeLane(core).then((available) => {
				if (core.closed) return;
				if (available === false) setConnection(core, { phase: "unavailable" });
				else scheduleReconnect(core);
			});
			return;
		}
		scheduleReconnect(core);
	};
	candidate.onerror = () => {
		// `onclose` follows; nothing to do here.
	};
}

function expectHello(core: WorkspaceChatCore, candidate: SocketLike): void {
	core.helloTimer = core.setTimeoutFn(() => {
		core.helloTimer = null;
		if (core.socket === candidate) dropSocket(core, "no hello");
	}, core.helloTimeoutMs);
}

function handleHello(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "hello" }>,
): void {
	if (core.helloTimer !== null) {
		core.clearTimeoutFn(core.helloTimer);
		core.helloTimer = null;
	}
	// The object says hello again once it has read the models.
	const opening = core.connection.phase !== "open";
	if (opening) {
		core.attempt = 0;
		core.openedAt = core.nowFn();
	}
	if (core.state.cursor !== null && message.cursor < core.state.cursor) {
		// The object's ledger is shorter than what this tab folded: it
		// was reset or replaced. Local state is stale, start over.
		resetForShorterLedger(core);
	}
	core.state = {
		...setWaitingApprovals(
			setWorkspaceUsage(
				setConversations(core.state, [
					...message.conversations,
					...(message.archived ?? []),
				]),
				message.usage,
				message.cursor,
			),
			message.waiting,
		),
		models: message.models ?? core.state.models,
		conversationModel:
			message.conversationModel?.conversationId === core.conversationId
				? message.conversationModel
				: core.state.conversationModel,
		approvalMode:
			message.approvalMode?.conversationId === core.conversationId
				? {
						mode: message.approvalMode.mode,
						backgroundMode: message.approvalMode.backgroundMode,
						highest: message.approvalMode.highest,
					}
				: core.state.approvalMode,
		commandRules: message.commandRules ?? [],
		chatStates: message.chatStates ?? [],
		viewerId: message.viewerId ?? null,
	};
	if (core.state.lastError?.code === "not_connected")
		core.state = { ...core.state, lastError: null };
	core.connection = { phase: "open", since: core.openedAt };
	publishOpening(core);
	if (opening) for (const queued of core.outbox.values()) send(core, queued);
}

function handle(
	core: WorkspaceChatCore,
	message: WorkspaceChatServerMessage,
): void {
	armLiveness(core);
	if (isLedgerEvent(message)) {
		handleLedgerEvent(core, message);
		return;
	}
	switch (message.type) {
		case "browser.presentation":
			if (message.conversationId !== core.conversationId) return;
			core.state = { ...core.state, browserPresentation: message.revision };
			publish(core);
			return;
		case "browser.view":
			if (message.conversationId !== core.conversationId) return;
			if (!message.view && core.state.browserView?.turnId !== message.turnId)
				return;
			core.state = {
				...core.state,
				browserView: message.view ? message : undefined,
			};
			publish(core);
			return;
		case "hello":
			handleHello(core, message);
			return;
		case "command_rules":
			core.state = { ...core.state, commandRules: message.rules };
			publish(core);
			return;
		case "chat_states":
			core.state = { ...core.state, chatStates: message.states };
			publish(core);
			return;
		case "chat_pins":
			if (message.conversationId !== core.conversationId) return;
			core.state = { ...core.state, pins: message.pins };
			publish(core);
			return;
		case "approval_mode":
			if (message.conversationId !== core.conversationId) return;
			core.state = {
				...core.state,
				approvalMode: {
					mode: message.mode,
					highest: message.highest,
					backgroundMode: message.backgroundMode,
				},
			};
			publish(core);
			return;
		case "history.changed":
			core.historyRequests
				.get(message.requestId)
				?.resolve(message.conversationId);
			core.historyRequests.delete(message.requestId);
			return;
		case "conversation.deleted":
			core.state = setWorkspaceUsage(
				removeConversation(core.state, message.conversationId),
				message.usage,
				message.cursor,
			);
			publish(core);
			return;
		case "caught_up":
			handleCaughtUp(core, message);
			return;
		case "replay.more":
			handleReplayMore(core, message);
			return;
		case "turn.accepted":
			handleTurnAccepted(core, message);
			return;
		case "next_message.suggested":
			core.state = {
				...core.state,
				nextMessage: {
					conversationId: message.conversationId,
					turnId: message.turnId,
					text: message.text,
				},
			};
			publish(core);
			return;
		case "staged.output":
			handleStagedOutput(core, message);
			return;
		case "ledger.page":
			handleLedgerPage(core, message);
			return;
		case "approvals.decided":
			handleApprovalsDecided(core, message);
			return;
		case "pong":
			return;
		case "error":
			handleServerError(core, message);
			return;
	}
}

export function selectConversation(
	core: WorkspaceChatCore,
	nextId: string | null,
): boolean {
	if (
		!core.socket ||
		core.connection.phase !== "open" ||
		core.catchingUp ||
		core.outbox.size ||
		core.runs.size ||
		core.state.lastError?.code === "conversation_deleted"
	)
		return false;
	const kept = takeKeptChat(core.options.workspaceId, nextId);
	if (
		!send(core, {
			type: "subscribe",
			conversationId: nextId,
			cursor: kept?.cursor ?? null,
		})
	)
		return false;

	keepChat(core.options.workspaceId, core.state);
	resetForSelection(core, nextId, kept);
	expectHello(core, core.socket);
	setConnection(core, { phase: "connecting", attempt: core.attempt });
	return true;
}

export function retry(core: WorkspaceChatCore): void {
	if (core.closed || core.socket) return;
	if (core.retryTimer !== null) {
		core.clearTimeoutFn(core.retryTimer);
		core.retryTimer = null;
	}
	core.attempt = 0;
	establish(core);
}

export function close(core: WorkspaceChatCore): void {
	if (
		!core.closed &&
		!core.leaving &&
		core.outbox.size &&
		core.connection.phase !== "unavailable"
	) {
		// The person left with a message on its way: see it delivered first. The
		// kept copy sends it from the next page if this one does not manage.
		core.leaving = true;
		core.listeners.clear();
		core.setTimeoutFn(() => close(core), LEAVING_LIMIT_MS);
		return;
	}
	if (core.closed) return;
	core.closed = true;
	core.stopOnline();
	if (!core.leaving && !core.catchingUp && !core.outbox.size)
		keepChat(core.options.workspaceId, core.state);
	if (core.retryTimer !== null) core.clearTimeoutFn(core.retryTimer);
	const current = core.socket;
	core.socket = null;
	clearTimers(core);
	if (current) {
		current.onclose = null;
		try {
			current.close(1000, "closed");
		} catch {
			// Already gone.
		}
	}
	setConnection(core, { phase: "closed" });
}
