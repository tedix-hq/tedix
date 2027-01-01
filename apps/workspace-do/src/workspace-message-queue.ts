import { decisionNoteKey } from "./workspace-turn-learning";
import type { TurnRow, QueuedMessageRow } from "./workspace-chat-rows";
import { isOwnComputerModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import type {
	WorkspaceImageAttachment,
	WorkspaceUserMessage,
} from "./attachments";
import type { SqlEventLedger } from "./event-ledger";
import {
	type TurnRequest,
	type WorkspaceEnv,
	type WorkspaceScope,
} from "./env";
import {
	workspaceSessionAccess,
	type WorkspaceSession,
} from "./session-access";
import {
	piApprovalKey,
	wakeParkedPiTurn,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { AddedMessage } from "./turn-result";
import type { ClientFrame } from "./wire-client-frames";
import type { WireEventBody } from "./wire-events";
import type { WorkspaceDoHost } from "./workspace-do-host";
import {
	createQueuedMessageRow,
	editQueuedRequest,
	formatDecisionNotes,
	queuedChangeEvent,
	readQueuedRequest,
	type QueueMessageInput,
} from "./workspace-message-queue-rows";

export { queuedReceipt } from "./workspace-message-queue-rows";

/** What a queued message needs to start a turn of its own. */
export interface QueuedRequest {
	input: TurnRequest;
	/** The model resolved when queued, used only to keep local turns separate. */
	selectedModelId?: string;
	imageAttachments?: WorkspaceImageAttachment[];
	displayText?: string;
	shown: Pick<
		Extract<WireEventBody, { type: "message.queued" }>,
		| "text"
		| "displayText"
		| "attachments"
		| "authorId"
		| "authorKind"
		| "fromAppId"
		| "delivery"
	>;
}

/** Results of decisions the person made while a turn was still working. */
export interface DecisionNote {
	by: string;
	tediId: string | null;
	originTurnIds?: string[];
	/** What the model reads: each decision and the call's result. */
	text: string;
	/** What the chat shows, e.g. "Approved the requested action." */
	displayText: string;
	denied?: true;
}

interface Host {
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	readonly ctx: DurableObjectState;
	readonly env: WorkspaceEnv;
	scheduleAlarm(due: number): Promise<void>;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	diagnostics(): Partial<WorkspaceLogFields>;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

export function createWorkspaceMessageQueue(host: Host) {
	/** A message held for a working turn; not one that became a turn itself. */
	function queuedMessage(messageId: string): QueuedMessageRow | undefined {
		return host.store.exec<QueuedMessageRow>(
			"SELECT * FROM queued_messages WHERE message_id = ? AND status != 'started'",
			messageId,
		)[0];
	}

	/** Messages no turn has read yet, with the selected next message first. */
	function queuedMessages(conversationId: string): QueuedMessageRow[] {
		return host.store.exec<QueuedMessageRow>(
			"SELECT * FROM queued_messages WHERE conversation_id = ? AND status IN ('queued', 'next') ORDER BY (status = 'next') DESC, rowid ASC",
			conversationId,
		);
	}

	/** A turn parked for approval would leave a new message unanswered. */
	function wakeIfParked(turn: TurnRow) {
		const wait = host.store.get<PiApprovalRegistration>(
			piApprovalKey(turn.turn_id),
		);
		if (wait?.pending)
			wakeParkedPiTurn(host.ctx, turn.conversation_id, turn.turn_id, wait);
	}

	/** Hold a message for the turn that is working, and show it as waiting. */
	function queueMessage(
		working: TurnRow,
		messageId: string,
		now: string,
		message: QueueMessageInput,
	): QueuedMessageRow {
		const row = createQueuedMessageRow(working, messageId, now, message);
		// The row comes first: the activity feed names the sender from it.
		host.store.run(
			"INSERT OR REPLACE INTO queued_messages (message_id, conversation_id, at, status, turn_id, seq, actor_id, actor_kind, model_text, request) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)",
			row.message_id,
			row.conversation_id,
			row.at,
			row.turn_id,
			row.actor_id,
			row.actor_kind,
			row.model_text,
			row.request,
		);
		row.seq = host.events.append(working.conversation_id, {
			type: "message.queued",
			turnId: working.turn_id,
			messageId,
			...message.request.shown,
		}).seq;
		host.store.run(
			"UPDATE queued_messages SET seq = ? WHERE message_id = ?",
			row.seq,
			messageId,
		);
		host.store.run(
			"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
			now,
			now,
			working.conversation_id,
		);
		// A message that waits for the next turn leaves the parked one alone.
		if (!message.request.input.delivery) wakeIfParked(working);
		return row;
	}

	function returnQueuedMessage(message: QueuedMessageRow) {
		host.store.run(
			"UPDATE queued_messages SET status = 'returned' WHERE message_id = ?",
			message.message_id,
		);
		host.events.append(message.conversation_id, {
			type: "message.returned",
			turnId: message.turn_id,
			messageId: message.message_id,
			...readQueuedRequest(message).shown,
		});
	}

	function publishQueuedChange(
		message: QueuedMessageRow,
		request: QueuedRequest,
		status: "queued" | "next" | "editing",
	) {
		host.events.append(
			message.conversation_id,
			queuedChangeEvent(message, request, status),
		);
	}

	function changeQueuedMessage(
		session: WorkspaceSession,
		frame: Extract<ClientFrame, { type: "change_queued_message" }>,
	): boolean {
		if (typeof frame.messageId !== "string" || session.actorKind !== "user")
			throw new Error("You can only change a message you sent");
		return host.ctx.storage.transactionSync(() => {
			const [message] = host.store.exec<QueuedMessageRow>(
				"SELECT * FROM queued_messages WHERE message_id = ?",
				frame.messageId,
			);
			if (
				!message ||
				message.conversation_id !== frame.conversationId ||
				message.actor_kind !== "user" ||
				message.actor_id !== session.actorId
			)
				throw new Error(
					"You can only change a message you sent in this conversation",
				);
			if (message.status === "removed" && frame.action === "remove")
				return false;
			if (message.status === "editing") {
				if (frame.action === "begin_edit") return false;
				if (frame.action !== "save_edit" && frame.action !== "cancel_edit")
					throw new Error("This message is being edited");
			} else if (message.status !== "queued" && message.status !== "next") {
				throw new Error("This message has already left the queue");
			} else if (
				frame.action === "save_edit" ||
				frame.action === "cancel_edit"
			) {
				throw new Error("This message is no longer being edited");
			}

			switch (frame.action) {
				case "begin_edit":
				case "cancel_edit": {
					const status = frame.action === "begin_edit" ? "editing" : "queued";
					host.store.run(
						"UPDATE queued_messages SET status = ? WHERE message_id = ?",
						status,
						message.message_id,
					);
					publishQueuedChange(message, readQueuedRequest(message), status);
					return status === "queued";
				}
				case "edit":
				case "save_edit": {
					const text = typeof frame.text === "string" ? frame.text.trim() : "";
					if (!text) throw new Error("A message needs text");
					if (!text.isWellFormed())
						throw new Error("The edited text has an incomplete character");
					const { request, modelText } = editQueuedRequest(message, text);
					const status = message.status === "next" ? "next" : "queued";
					host.store.run(
						"UPDATE queued_messages SET status = ?, model_text = ?, request = ? WHERE message_id = ?",
						status,
						modelText,
						JSON.stringify(request),
						message.message_id,
					);
					publishQueuedChange(message, request, status);
					return frame.action === "save_edit";
				}
				case "remove":
					// Keep the receipt so a replay of the original send cannot recreate it.
					host.store.run(
						"UPDATE queued_messages SET status = 'removed' WHERE message_id = ?",
						message.message_id,
					);
					host.events.append(message.conversation_id, {
						type: "message.queue_removed",
						turnId: message.turn_id,
						messageId: message.message_id,
					});
					return false;
				case "move_next":
				case "send_next": {
					const request = readQueuedRequest(message);
					const sendNow =
						frame.action === "send_next" && request.input.delivery === "queue";
					if (message.status === "next" && !sendNow) return false;
					if (sendNow) {
						delete request.input.delivery;
						delete request.shown.delivery;
						host.store.run(
							"UPDATE queued_messages SET request = ? WHERE message_id = ?",
							JSON.stringify(request),
							message.message_id,
						);
					}
					const [previous] = host.store.exec<QueuedMessageRow>(
						"SELECT * FROM queued_messages WHERE conversation_id = ? AND status = 'next'",
						message.conversation_id,
					);
					if (previous && previous.message_id !== message.message_id) {
						host.store.run(
							"UPDATE queued_messages SET status = 'queued' WHERE message_id = ?",
							previous.message_id,
						);
						publishQueuedChange(
							previous,
							readQueuedRequest(previous),
							"queued",
						);
					}
					host.store.run(
						"UPDATE queued_messages SET status = 'next' WHERE message_id = ?",
						message.message_id,
					);
					publishQueuedChange(message, request, "next");
					// Sent into the working turn, it may be waiting on an approval.
					const working = sendNow
						? host.runningTurnIn(message.conversation_id)
						: undefined;
					if (working) wakeIfParked(working);
					return false;
				}
				default:
					throw new Error("Unknown queued message action");
			}
		});
	}

	/**
	 * Hand a working turn the messages sent since its last model call. Each
	 * joins the conversation as the person's message, in this turn, and the
	 * chat stops showing it as unread.
	 */
	function takeQueuedMessages(
		scope: WorkspaceScope,
		turnId: string,
	): AddedMessage[] {
		host.bindScope(scope);
		const turn = host.turn(turnId);
		if (!turn || turn.status !== "running") return [];
		const taken: AddedMessage[] = [];
		for (const message of queuedMessages(turn.conversation_id)) {
			const request = readQueuedRequest(message);
			// It waits for a turn of its own; later ones may still join this one.
			if (request.input.delivery === "queue") continue;
			// A denial needs its own acknowledgment. Explicit model picks and
			// local defaults also need a separate turn.
			if (
				request.input.denialAcknowledgment ||
				request.input.modelId ||
				request.input.reasoningEffort ||
				isOwnComputerModelId(request.selectedModelId ?? request.input.modelId)
			)
				break;
			// A message addressed to someone else needs their own turn: another
			// tedi, or the workspace agent while a picked tedi answers.
			const addressed = request.input.tediId ?? null;
			if (
				addressed
					? addressed !== turn.tedi_id
					: request.input.actorKind === "user" && turn.tedi_id
			)
				break;
			const now = new Date().toISOString();
			host.store.run(
				"UPDATE queued_messages SET status = 'read', turn_id = ? WHERE message_id = ?",
				turnId,
				message.message_id,
			);
			const images = request.imageAttachments?.length
				? { imageAttachments: request.imageAttachments }
				: {};
			host.store.run(
				"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
				turn.conversation_id,
				turnId,
				now,
				JSON.stringify({
					role: "user",
					content: message.model_text,
					timestamp: Date.parse(now),
					...images,
				} satisfies WorkspaceUserMessage),
			);
			host.events.append(turn.conversation_id, {
				type: "message.read",
				turnId,
				messageId: message.message_id,
				...request.shown,
			});
			taken.push({
				id: message.message_id,
				text: message.model_text,
				...images,
			});
		}
		return taken;
	}

	/**
	 * Every message this turn has read, after handing it the unread ones. The
	 * caller skips what it holds, so a reply lost on the way loses no message.
	 */
	function readQueuedMessages(
		scope: WorkspaceScope,
		turnId: string,
	): AddedMessage[] {
		host.bindScope(scope);
		const read = host.store
			.exec<QueuedMessageRow>(
				"SELECT * FROM queued_messages WHERE turn_id = ? AND status = 'read' ORDER BY rowid ASC",
				turnId,
			)
			.map((message) => {
				const { imageAttachments } = readQueuedRequest(message);
				return {
					id: message.message_id,
					text: message.model_text,
					...(imageAttachments?.length ? { imageAttachments } : {}),
				};
			});
		// The person may have put a later message first.
		return [...read, ...takeQueuedMessages(scope, turnId)];
	}

	/**
	 * A turn ended before it read everything sent to it: the oldest unread
	 * message starts the next turn, and that turn reads the rest. True when a
	 * turn started.
	 */
	async function startQueuedMessage(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<boolean> {
		const working = host.runningTurnIn(conversationId);
		const [next] = queuedMessages(conversationId);
		if (working && next) wakeIfParked(working);
		if (working || !next) return false;
		// The sender may have lost access while the message waited.
		if (next.actor_kind === "user") {
			const access = await workspaceSessionAccess(
				host.env,
				{ scope, actorId: next.actor_id, actorKind: "user", scopes: null },
				true,
			);
			if (access === "unknown") {
				await host.scheduleAlarm(Date.now() + 1_000);
				return false;
			}
			// Another caller may have taken or changed the queue during the read.
			if (
				host.runningTurnIn(conversationId) ||
				queuedMessages(conversationId)[0]?.message_id !== next.message_id
			)
				return false;
			if (access === "denied") {
				returnQueuedMessage(next);
				return startQueuedMessage(scope, conversationId);
			}
		}
		const request = readQueuedRequest(next);
		host.store.run(
			"UPDATE queued_messages SET status = 'started' WHERE message_id = ?",
			next.message_id,
		);
		try {
			await host.sendTurn(
				scope,
				{ ...request.input, turnId: next.message_id, conversationId },
				request.displayText,
			);
			return true;
		} catch (error) {
			// It cannot start a turn (its model is gone, say). Hand it back so
			// the chat does not show it as unread for ever.
			workspaceLog.warn("A queued message did not start a turn", {
				event: "workspace.queued_message_not_started",
				error,
				...host.diagnostics(),
			});
			if (!host.turn(next.message_id)) returnQueuedMessage(next);
			return false;
		}
	}

	function queueDecisionNote(conversationId: string, note: DecisionNote) {
		const key = `decision-notes:${conversationId}`;
		host.store.put(key, [...(host.store.get<DecisionNote[]>(key) ?? []), note]);
	}

	/** Decisions made while a turn was working, taken once. */
	function takeDecisionNotes(conversationId: string): DecisionNote[] {
		const key = `decision-notes:${conversationId}`;
		const notes = host.store.get<DecisionNote[]>(key) ?? [];
		if (notes.length) host.store.delete(key);
		return notes;
	}

	/**
	 * After a turn finishes, answer the decisions the person made while it
	 * worked, in one turn. A stopped or failed turn leaves them for the
	 * person's next message, so nothing starts on its own after a Stop.
	 */
	async function continueAfterDecisions(
		scope: WorkspaceScope,
		conversationId: string,
	) {
		if (host.runningTurnIn(conversationId)) return;
		const notes = takeDecisionNotes(conversationId);
		if (!notes.length) return;
		try {
			await sendDecisionNotes(scope, conversationId, notes);
		} catch (error) {
			const key = `decision-notes:${conversationId}`;
			host.store.put(key, [
				...notes,
				...(host.store.get<DecisionNote[]>(key) ?? []),
			]);
			throw error;
		}
	}

	function createOrigins(turnId: string): string[] {
		return host.store.get<string[]>(`create-origins:${turnId}`) ?? [turnId];
	}

	/** This turn also answers the request of `originTurnId`, so its creates repeat that request's. */
	function continueCreateOrigins(turnId: string, originTurnId: string) {
		host.store.put(`create-origins:${turnId}`, [
			...new Set([originTurnId, turnId].flatMap(createOrigins)),
		]);
	}

	async function sendDecisionNotes(
		scope: WorkspaceScope,
		conversationId: string,
		notes: DecisionNote[],
	) {
		const { actorId, text, displayText, tediId, originTurnIds } =
			formatDecisionNotes(notes);
		const turnId = crypto.randomUUID();
		host.store.put(`create-origins:${turnId}`, originTurnIds);
		host.store.put(decisionNoteKey(turnId), true);
		return host.sendTurn(
			scope,
			{
				turnId,
				conversationId,
				actorId,
				actorKind: "user",
				text,
				...(notes.every(({ denied }) => denied)
					? { denialAcknowledgment: true as const }
					: {}),
				...(tediId ? { tediId } : {}),
			},
			displayText,
		);
	}
	return {
		queuedMessage,
		queuedMessages,
		queueMessage,
		returnQueuedMessage,
		changeQueuedMessage,
		readQueuedMessages,
		startQueuedMessage,
		queueDecisionNote,
		takeDecisionNotes,
		continueAfterDecisions,
		createOrigins,
		continueCreateOrigins,
		sendDecisionNotes,
	};
}
