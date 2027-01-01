import type {
	AgentBrowserChatOperation,
	AgentBrowserChatRuntime,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { chatImportSource } from "@tedix/api-contract/schemas/chat-import";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import {
	forgetInterruptionCheck,
	readInterruptionCheck,
	startInterruptionCheck,
} from "./test-chat-interruption";
import type { WireEvent } from "./wire-events";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import type { createWorkspaceConversations } from "./workspace-conversations";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import {
	piApprovalKey,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";

interface Host {
	readonly store: WorkspaceStorage;
	readonly events: Pick<
		SqlEventLedger,
		"replay" | "history" | "ofTurn" | "firstTurnText"
	>;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"queuedMessages"
	>;
	readonly conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		"conversationRow" | "removeConversation"
	>;
	readonly waiters: Map<string, Array<() => void>>;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	sendTurn(scope: WorkspaceScope, input: TurnRequest): Promise<unknown>;
	listConversationTurnIds(
		scope: WorkspaceScope,
		conversationId: string,
	): string[];
}

export function createWorkspaceTurnReads(host: Host) {
	/** Live replay: events after a cursor, one conversation or the whole object. */
	function readEvents(
		scope: WorkspaceScope,
		input: {
			conversationId?: string | null;
			after?: number;
			limit?: number;
		} = {},
	): WireEvent[] {
		host.bindScope(scope);
		return host.events
			.replay(input.after ?? 0, input.conversationId ?? null, input.limit)
			.map((event) => withTurnAuthors(event));
	}

	/** History paging for one conversation: the newest events before a cursor. */
	function readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input: { before?: number | null; limit?: number } = {},
	): WireEvent[] {
		host.bindScope(scope);
		return host.events
			.history(conversationId, input.before ?? null, input.limit)
			.map((event) => withTurnAuthors(event));
	}

	function withTurnAuthors(stored: WireEvent): WireEvent {
		if (stored.type !== "turn.started") return stored;
		// Only the label can differ from what is stored, never the saved message.
		const event = stored.importedFrom
			? {
					...stored,
					importedFrom: chatImportSource(
						stored.importedFrom,
						host.events.firstTurnText(stored.conversationId) ?? "",
					),
				}
			: stored;
		const turn = host.turn(event.turnId);
		if (!turn) return event;
		const authors = {
			authorId: turn.actor_id,
			authorKind:
				turn.actor_kind === "tedi" ? ("tedi" as const) : ("person" as const),
			respondingTediId: respondingTediId(turn),
		};
		return { ...event, ...authors };
	}

	function readTurn(scope: WorkspaceScope, turnId: string) {
		host.bindScope(scope);
		const row = host.turn(turnId);
		if (!row) return null;
		const model = host.events.ofTurn(turnId, "turn.model").at(-1);
		const done = host.events.ofTurn(turnId, "assistant.done").at(-1);
		const used = host.events.ofTurn(turnId, "turn.usage").at(-1);
		return {
			turnId,
			conversationId: row.conversation_id,
			status: row.status,
			usage:
				(done?.type === "assistant.done" ? done.usage : undefined) ??
				(used?.type === "turn.usage" ? used.usage : null),
			text: row.text,
			error: row.error,
			startedAt: row.started_at,
			finishedAt: row.finished_at,
			firstSeq: row.first_seq,
			actorKind: row.actor_kind,
			model: model?.type === "turn.model" ? model.model : null,
		};
	}

	/** How turns ended, without their text. Unknown turn IDs are left out. */
	function readTurnOutcomes(scope: WorkspaceScope, turnIds: string[]) {
		host.bindScope(scope);
		return host.store
			.exec<{
				turn_id: string;
				conversation_id: string;
				status: TurnRow["status"];
				replied: number;
			}>(
				`SELECT turn_id, conversation_id, status, COALESCE(text, '') <> '' AS replied
				FROM turns WHERE turn_id IN (SELECT value FROM json_each(?))`,
				JSON.stringify(turnIds),
			)
			.map((row) => ({
				turnId: row.turn_id,
				conversationId: row.conversation_id,
				status: row.status,
				replied: Boolean(row.replied),
			}));
	}

	async function agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): ReturnType<AgentBrowserChatRuntime["agentBrowserChat"]> {
		host.bindScope(scope);
		const actorId = `external-agent-session:${sessionId}`;
		const { turnId } = operation;
		const deletedKey = `agent-browser-chat-deleted:${actorId}:${turnId}`;
		const owned = (turn: TurnRow | undefined): turn is TurnRow =>
			turn?.actor_kind === "external_agent" && turn.actor_id === actorId;
		let turn = host.turn(turnId);
		if (!turn && host.store.get(deletedKey))
			return operation.type === "delete" ? "deleted" : null;
		const modelKey = `agent-browser-chat-model:${actorId}:${turnId}`;
		if (!turn && operation.type === "send") {
			// The same check a person's pick passes: only a model the
			// organization offers in chat is accepted.
			if (operation.interruptionCheck)
				startInterruptionCheck(host.store, turnId);
			try {
				await host.sendTurn(scope, {
					turnId,
					actorId,
					actorKind: "external_agent",
					text: operation.text,
					...(operation.modelId ? { modelId: operation.modelId } : {}),
					...(operation.interruptionCheck
						? { interruptionCheck: true as const }
						: {}),
				});
			} catch (error) {
				if (!host.turn(turnId)) forgetInterruptionCheck(host.store, turnId);
				throw error;
			}
			turn = host.turn(turnId);
			if (operation.modelId && turn)
				host.store.put(modelKey, operation.modelId);
		}
		if (!owned(turn)) return null;
		if (operation.type === "delete") {
			// A browser check owns exactly one turn. Refuse a chat that a
			// different caller continued or that still has a reply in progress.
			if (
				turn.status === "running" ||
				host.queue.queuedMessages(turn.conversation_id).length ||
				host.listConversationTurnIds(scope, turn.conversation_id).length !== 1
			)
				return "busy";
			host.conversations.conversationRow(turn.conversation_id);
			host.conversations.removeConversation(turn.conversation_id, {
				deletedKey,
			});
			forgetInterruptionCheck(host.store, turnId);
			return "deleted";
		}
		return {
			turnId,
			conversationId: turn.conversation_id,
			status: turn.status,
			reply: turn.text?.slice(0, 4000) ?? null,
			error: turn.error?.slice(0, 1000) ?? null,
			model: host.store.get<string>(modelKey) ?? null,
			interruptionCheck: readInterruptionCheck(host.store, turnId),
		};
	}

	/** Resolve when the turn ends or waits for an approval, or after `timeoutMs`. */
	async function awaitTurn(
		scope: WorkspaceScope,
		turnId: string,
		timeoutMs: number,
	) {
		host.bindScope(scope);
		const row = host.turn(turnId);
		if (!row) throw new Error("Unknown turn");
		if (row.status !== "running" || timeoutMs <= 0) return turnOutcome(row);
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			const waiters = host.waiters.get(turnId) ?? [];
			waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
			host.waiters.set(turnId, waiters);
		});
		return turnOutcome(host.turn(turnId) ?? row);
	}

	function turnOutcome(row: TurnRow) {
		return {
			status: row.status,
			conversationId: row.conversation_id,
			...(row.text !== null ? { text: row.text } : {}),
			...(row.error !== null ? { error: row.error } : {}),
			...(row.status === "running" &&
			host.store.get<PiApprovalRegistration>(piApprovalKey(row.turn_id))
				?.pending
				? { waitingForApproval: true as const }
				: {}),
		};
	}

	return {
		readEvents,
		readLedger,
		withTurnAuthors,
		readTurn,
		readTurnOutcomes,
		agentBrowserChat,
		awaitTurn,
	};
}
