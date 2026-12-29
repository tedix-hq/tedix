import { chatWithoutMemory } from "./chat-without-memory";
import type { SqlEventLedger } from "./event-ledger";
import { conversationParticipants } from "./person-chats";
import type { WorkspaceStorage } from "./runtime";
import type { createWorkspaceConversations } from "./workspace-conversations";
import {
	privateMemoryKey,
	privateMemoryReader,
} from "./workspace-private-memory";

/**
 * The events a fork shows. Cards that ask for a decision or follow a run stay
 * with the chat they belong to, and usage is counted there once. A finished
 * reply is whole in `assistant.done`, so its deltas are left behind.
 */
const FORKED_EVENTS = [
	"turn.started",
	"turn.model",
	"message.read",
	"step.started",
	"step.finished",
	"assistant.done",
	"turn.finished",
	"view.shown",
	"image.shown",
	"conversation.summarized",
	"conversation.cleared",
];

/** Forked rows per statement batch, bounding one read from SQLite. */
const PAGE = 200;

interface Host {
	readonly store: WorkspaceStorage;
	readonly ctx: DurableObjectState;
	readonly events: Pick<SqlEventLedger, "append">;
	readonly conversations: Pick<
		ReturnType<typeof createWorkspaceConversations>,
		"assertConversationWritable" | "conversationTediId"
	>;
	markPersonChats(userIds: string[]): void;
	flushPersonChatsSoon(): void;
}

export function createWorkspaceConversationFork(host: Host) {
	/** `/fork`: a new chat with this one through its last finished reply. */
	function forkConversation(conversationId: string): string {
		host.conversations.assertConversationWritable(conversationId);
		const [source] = host.store.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			conversationId,
		);
		if (!source) throw new Error("Unknown conversation");
		const [last] = host.store.exec<{ first_seq: number }>(
			"SELECT first_seq FROM turns WHERE conversation_id = ? AND status = 'finished' AND first_seq IS NOT NULL ORDER BY first_seq DESC LIMIT 1",
			conversationId,
		);
		if (!last) throw new Error("There is no finished reply to fork yet.");
		const turnIds = new Map(
			host.store
				.exec<{ turn_id: string }>(
					"SELECT turn_id FROM turns WHERE conversation_id = ? AND status != 'running' AND first_seq <= ?",
					conversationId,
					last.first_seq,
				)
				.map(({ turn_id }) => [turn_id, crypto.randomUUID()]),
		);
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const withoutMemory = chatWithoutMemory(host.store, conversationId);
		const memoryReader = privateMemoryReader(host.store, conversationId);
		host.ctx.storage.transactionSync(() => {
			if (memoryReader) host.store.put(privateMemoryKey(id), memoryReader);
			host.store.run(
				"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at, without_memory) VALUES (?, ?, ?, ?, ?, ?)",
				id,
				source.title,
				now,
				now,
				now,
				withoutMemory ? 1 : null,
			);
			for (const [from, to] of turnIds) {
				host.store.run(
					"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, error) SELECT ?, ?, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, error FROM turns WHERE turn_id = ?",
					to,
					id,
					from,
				);
			}
			copyMessages(conversationId, id, turnIds);
			copyEvents(conversationId, id, turnIds);
			const summary = host.store.get<string>(`compaction:${conversationId}`);
			if (summary) host.store.put(`compaction:${id}`, summary);
		});
		host.markPersonChats(conversationParticipants(host.store, id));
		host.flushPersonChatsSoon();
		host.events.append(id, {
			type: "conversation.updated",
			conversationId: id,
			...(source.title ? { title: source.title } : {}),
			tediId: host.conversations.conversationTediId(id),
			...(withoutMemory ? { withoutMemory: true as const } : {}),
		});
		return id;
	}

	function copyMessages(
		from: string,
		to: string,
		turnIds: ReadonlyMap<string, string>,
	) {
		let after = 0;
		for (;;) {
			const rows = host.store.exec<{
				seq: number;
				turn_id: string;
				at: string;
				message: string;
			}>(
				`SELECT seq, turn_id, at, message FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ${PAGE}`,
				from,
				after,
			);
			for (const row of rows) {
				const turnId = turnIds.get(row.turn_id);
				if (turnId)
					host.store.run(
						"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
						to,
						turnId,
						row.at,
						row.message,
					);
			}
			if (rows.length < PAGE) return;
			after = rows.at(-1)!.seq;
		}
	}

	function copyEvents(
		from: string,
		to: string,
		turnIds: ReadonlyMap<string, string>,
	) {
		const types = FORKED_EVENTS.map(() => "?").join(", ");
		let after = 0;
		for (;;) {
			const rows = host.store.exec<{
				seq: number;
				turn_id: string;
				at: string;
				type: string;
				body: string;
			}>(
				`SELECT seq, turn_id, at, type, body FROM events WHERE conversation_id = ? AND seq > ? AND type IN (${types}) ORDER BY seq LIMIT ${PAGE}`,
				from,
				after,
				...FORKED_EVENTS,
			);
			for (const row of rows) {
				const turnId = turnIds.get(row.turn_id);
				if (!turnId) continue;
				const body = forkedBody(JSON.parse(row.body), row.turn_id, turnIds);
				const [event] = host.store.exec<{ seq: number }>(
					"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, ?, ?, ?) RETURNING seq",
					to,
					turnId,
					row.at,
					row.type,
					JSON.stringify(body),
				);
				if (row.type === "turn.started")
					host.store.run(
						"UPDATE turns SET first_seq = ? WHERE turn_id = ?",
						event!.seq,
						turnId,
					);
			}
			if (rows.length < PAGE) return;
			after = rows.at(-1)!.seq;
		}
	}

	function forkedBody(
		body: Record<string, unknown>,
		turnId: string,
		turnIds: ReadonlyMap<string, string>,
	) {
		const next = turnIds.get(turnId)!;
		if ("turnId" in body) body.turnId = next;
		if (body.messageId === turnId) body.messageId = next;
		if (typeof body.stepId === "string")
			body.stepId = body.stepId.replace(turnId, next);
		for (const key of ["retryOfTurnId", "continueOfTurnId"]) {
			const other = body[key];
			if (typeof other !== "string") continue;
			if (turnIds.has(other)) body[key] = turnIds.get(other);
			else delete body[key];
		}
		delete body.usage;
		delete body.replyThroughSeq;
		return body;
	}

	return { forkConversation };
}
