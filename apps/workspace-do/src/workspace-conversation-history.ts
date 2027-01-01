import { chatWithoutMemory } from "./chat-without-memory";
/**
 * Cutting a chat back to an earlier message ("Edit from here") and copying it
 * up to a reply into a new chat ("Fork from here").
 */
import type { Message } from "@earendil-works/pi-ai";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent } from "./wire-events";
import type { TurnRow } from "./workspace-chat-rows";
import { parentChatAddress, personalReadIn } from "./workspace-side-chat";
import { forgetDecidedCalls } from "./workspace-tedi-approval-answers";
import { visibleTurnReply } from "./workspace-turn-history";
import {
	privateMemoryKey,
	privateMemoryReader,
} from "./workspace-private-memory";

interface Host {
	bindScope(scope: WorkspaceScope): void;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	readonly ctx: DurableObjectState;
	readonly running: Pick<Map<string, AbortController>, "has">;
	readonly deciding: Pick<Map<string, Promise<void>>, "has">;
	assertConversationWritable(conversationId: string): void;
	announceConversation(event: WireEvent): void;
	conversationTediId(conversationId: string): string | null;
	markPersonChats(userIds: string[]): void;
	flushPersonChatsSoon(): void;
}

type CutTurn = Pick<
	TurnRow,
	"turn_id" | "actor_id" | "actor_kind" | "status" | "first_seq"
> & { text: string | null };

/** Only messages and results are copied: a card that asks for an answer stays behind. */
const FORKED_EVENTS = new Set([
	"turn.started",
	"turn.finished",
	"turn.model",
	"turn.runner",
	"assistant.delta",
	"assistant.done",
	"reply.restarted",
	"step.started",
	"step.finished",
	"message.read",
	"view.shown",
	"image.shown",
	"work.card",
	"reminder.posted",
	"conversation.summarized",
]);

export function createWorkspaceConversationHistory(host: Host) {
	const storage = host.store;

	/** A conversation's turns, oldest first. */
	function turnsOf(conversationId: string) {
		return storage.exec<CutTurn>(
			"SELECT turn_id, actor_id, actor_kind, status, first_seq, text FROM turns WHERE conversation_id = ? ORDER BY first_seq, rowid",
			conversationId,
		);
	}

	function split(conversationId: string, turnId: string) {
		host.assertConversationWritable(conversationId);
		const turns = turnsOf(conversationId);
		const index = turns.findIndex((turn) => turn.turn_id === turnId);
		if (index === -1)
			throw new Error("That message is no longer in this chat.");
		return { turns, index, target: turns[index]! };
	}

	/**
	 * The model's history of `turns` rebuilt from what the chat shows. Used when
	 * the summary of older messages was written after the cut, so it may repeat
	 * messages that are no longer kept, and the messages it replaced are gone.
	 */
	function rebuiltMessages(turns: CutTurn[]) {
		return turns.flatMap((turn) => {
			const [started] = host.events.ofTurn(turn.turn_id, "turn.started");
			if (started?.type !== "turn.started") return [];
			const timestamp = Date.parse(started.at);
			const added = host.events
				.ofTurn(turn.turn_id, "message.read")
				.flatMap((event) =>
					event.type === "message.read" ? [event.text] : [],
				);
			const files = started.attachments?.length
				? `\n[Attached: ${started.attachments.map((file) => file.title).join(", ")}]`
				: "";
			const asked = [started.text, ...added].join("\n\n") + files;
			const reply =
				turn.text?.trim() ||
				visibleTurnReply(host.events, turn.turn_id).partial.trim();
			const user: Message = {
				role: "user",
				content:
					turn.actor_kind === "user"
						? asked
						: wrapUntrustedInput(asked, turn.actor_kind),
				timestamp,
			};
			const rows: { turnId: string; at: string; message: Message }[] = [
				{ turnId: turn.turn_id, at: started.at, message: user },
			];
			if (reply)
				rows.push({
					turnId: turn.turn_id,
					at: started.at,
					message: {
						role: "assistant",
						content: [{ type: "text", text: reply }],
						timestamp,
						api: "openai-completions",
						provider: "tedix-chat-history",
						model: "kept-reply",
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0,
							},
						},
					},
				});
			return rows;
		});
	}

	function summarizedIn(turnIds: Set<string>) {
		return [...turnIds].some(
			(turnId) =>
				host.events.ofTurn(turnId, "conversation.summarized").length > 0,
		);
	}

	function insertMessages(
		conversationId: string,
		rows: { turnId: string; at: string; message: Message }[],
	) {
		for (const row of rows)
			storage.run(
				"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
				conversationId,
				row.turnId,
				row.at,
				JSON.stringify(row.message),
			);
	}

	function assertPerson(userId: string) {
		if (!userId) throw new Error("Sign in to change this chat.");
	}

	/** Remove the person's message and everything after it from the chat. */
	function rewindConversation(
		scope: WorkspaceScope,
		userId: string,
		{ conversationId, turnId }: { conversationId: string; turnId: string },
	): void {
		host.bindScope(scope);
		assertPerson(userId);
		const { turns, index, target } = split(conversationId, turnId);
		const removed = turns.slice(index);
		const removedIds = new Set(removed.map((turn) => turn.turn_id));
		const [started] = host.events.ofTurn(turnId, "turn.started");
		if (
			started?.type !== "turn.started" ||
			target.actor_kind !== "user" ||
			target.actor_id !== userId ||
			started.resumedWork ||
			started.runReport ||
			started.commandReport ||
			started.handedFrom
		)
			throw new Error("You can only edit a message you wrote.");
		const othersWrote = removed.some(
			(turn) =>
				(turn.actor_kind === "user" && turn.actor_id !== userId) ||
				host.events
					.ofTurn(turn.turn_id, "message.read")
					.some(
						(event) =>
							event.type === "message.read" &&
							event.authorKind === "person" &&
							event.authorId !== userId,
					),
		);
		if (othersWrote)
			throw new Error(
				"Someone else wrote after this message. Fork from an earlier reply instead.",
			);
		if (
			turns.some(
				(turn) =>
					turn.status === "running" ||
					turn.status === "waiting" ||
					host.running.has(turn.turn_id),
			) ||
			storage.exec(
				"SELECT 1 FROM queued_messages WHERE conversation_id = ? AND status IN ('queued', 'next', 'editing') LIMIT 1",
				conversationId,
			).length
		)
			throw new Error("Stop the reply and clear waiting messages first.");
		const approvals = storage
			.exec<{ approval_id: string; turn_id: string; status: string }>(
				"SELECT approval_id, turn_id, status FROM approvals WHERE conversation_id = ?",
				conversationId,
			)
			.filter((approval) => removedIds.has(approval.turn_id));
		if (
			approvals.some(
				(approval) =>
					approval.status === "pending" ||
					host.deciding.has(approval.approval_id),
			)
		)
			throw new Error("Approve or reject the waiting change first.");

		const personalRead = personalReadIn(host, conversationId);
		const sideChat = parentChatAddress(host, conversationId);
		const rebuild = summarizedIn(removedIds);
		const rebuilt = rebuild ? rebuiltMessages(turns.slice(0, index)) : [];
		const kept = new Set(turns.slice(0, index).map((turn) => turn.turn_id));
		host.ctx.storage.transactionSync(() => {
			for (const approval of approvals) {
				storage.run(
					"DELETE FROM staged_changes WHERE approval_id = ?",
					approval.approval_id,
				);
				storage.run(
					"DELETE FROM approvals WHERE approval_id = ?",
					approval.approval_id,
				);
				storage.delete(`approval-result:${approval.approval_id}`);
				storage.delete(`approval-wait:${approval.approval_id}`);
			}
			// What the removed replies cost stays counted for the chat.
			const at = target.first_seq ?? 0;
			const later = storage.exec<{
				seq: number;
				turn_id: string;
				usage: string | null;
			}>(
				"SELECT seq, turn_id, CASE WHEN type = 'assistant.done' THEN json_extract(body, '$.usage') END AS usage FROM events WHERE conversation_id = ? AND turn_id IS NOT NULL AND (seq >= ? OR turn_id IN (SELECT value FROM json_each(?)))",
				conversationId,
				at,
				JSON.stringify([...removedIds]),
			);
			for (const event of later) {
				if (kept.has(event.turn_id)) continue;
				// A notice posted after the message has a turn id but no turn row.
				removedIds.add(event.turn_id);
				if (event.usage)
					storage.run(
						"UPDATE events SET type = 'usage.removed', turn_id = NULL, body = json_object('type', 'usage.removed', 'usage', json(?)) WHERE seq = ?",
						event.usage,
						event.seq,
					);
				else storage.run("DELETE FROM events WHERE seq = ?", event.seq);
			}
			if (rebuild) {
				storage.run(
					"DELETE FROM messages WHERE conversation_id = ?",
					conversationId,
				);
				storage.delete(`compaction:${conversationId}`);
				insertMessages(conversationId, rebuilt);
			}
			for (const id of removedIds) {
				storage.run(
					"DELETE FROM messages WHERE conversation_id = ? AND turn_id = ?",
					conversationId,
					id,
				);
				storage.run("DELETE FROM turns WHERE turn_id = ?", id);
				storage.run("DELETE FROM chat_pins WHERE turn_id = ?", id);
				storage.delete(`create-origins:${id}`);
				forgetDecidedCalls(storage, id);
			}
			storage.delete(`decision-notes:${conversationId}`);
			storage.run(
				"UPDATE conversations SET updated_at = ?, last_turn_at = (SELECT MAX(started_at) FROM turns WHERE conversation_id = ?) WHERE id = ?",
				new Date().toISOString(),
				conversationId,
				conversationId,
			);
			host.events.append(conversationId, {
				type: "conversation.rewound",
				conversationId,
				turnIds: [...removedIds],
				...(personalRead ? { personalRead: true as const } : {}),
				...(sideChat
					? {
							sideChatParentId: `ws:${sideChat.workspaceId}:${sideChat.conversationId}`,
						}
					: {}),
			});
		});
		host.markPersonChats([userId]);
		host.flushPersonChatsSoon();
	}

	/** A new chat with this one's messages up to and including a reply. */
	function forkConversation(
		scope: WorkspaceScope,
		userId: string,
		{ conversationId, turnId }: { conversationId: string; turnId: string },
	): { conversationId: string } {
		host.bindScope(scope);
		assertPerson(userId);
		const { turns, index, target } = split(conversationId, turnId);
		if (target.status === "running" || host.running.has(turnId))
			throw new Error("Wait for the reply to finish before you fork it.");
		const kept = turns.slice(0, index + 1);
		const later = new Set(turns.slice(index + 1).map((turn) => turn.turn_id));
		const [source] = storage.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			conversationId,
		);
		if (!source) throw new Error("Unknown conversation");
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const withoutMemory = chatWithoutMemory(storage, conversationId);
		const sourceTitle = source.title ?? "Chat";
		const title = `${sourceTitle.slice(0, 190)} fork`;
		// Turn ids are unique in the workspace, so the copies get new ones.
		const copies = new Map(
			kept.map((turn) => [
				turn.turn_id,
				turn.turn_id.includes(":")
					? `${turn.turn_id}:fork:${id.slice(0, 8)}`
					: crypto.randomUUID(),
			]),
		);
		const personalRead = personalReadIn(host, conversationId);
		const rebuild = summarizedIn(later);
		const memoryReader = privateMemoryReader(storage, conversationId);
		const messages = rebuild
			? rebuiltMessages(kept)
			: storage
					.exec<{ turn_id: string; at: string; message: string }>(
						"SELECT turn_id, at, message FROM messages WHERE conversation_id = ? ORDER BY seq",
						conversationId,
					)
					.flatMap((row) =>
						copies.has(row.turn_id)
							? [
									{
										turnId: row.turn_id,
										at: row.at,
										message: JSON.parse(row.message) as Message,
									},
								]
							: [],
					);
		const summary = rebuild
			? undefined
			: storage.get<string>(`compaction:${conversationId}`);
		const events = storage
			.exec<{ turn_id: string; at: string; type: string; body: string }>(
				"SELECT turn_id, at, type, body FROM events WHERE conversation_id = ? AND turn_id IS NOT NULL ORDER BY seq",
				conversationId,
			)
			.filter(
				(event) =>
					copies.has(event.turn_id) &&
					FORKED_EVENTS.has(event.type) &&
					// The new chat has no summary when its history is rebuilt whole.
					!(rebuild && event.type === "conversation.summarized"),
			);
		let created!: WireEvent;
		host.ctx.storage.transactionSync(() => {
			if (memoryReader) storage.put(privateMemoryKey(id), memoryReader);
			storage.run(
				"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at, without_memory) VALUES (?, ?, ?, ?, ?, ?)",
				id,
				title,
				now,
				now,
				now,
				withoutMemory ? 1 : null,
			);
			for (const turn of kept) {
				storage.run(
					`INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, error)
					 SELECT ?, ?, started_at, finished_at, CASE WHEN status = 'waiting' THEN 'finished' ELSE status END, actor_id, actor_kind, tedi_id, text, error FROM turns WHERE turn_id = ?`,
					copies.get(turn.turn_id),
					id,
					turn.turn_id,
				);
			}
			for (const event of events) {
				const body = JSON.parse(event.body) as Record<string, unknown>;
				const copy = copies.get(event.turn_id)!;
				body.turnId = copy;
				if ("conversationId" in body) body.conversationId = id;
				for (const key of ["retryOfTurnId", "continueOfTurnId"]) {
					const referred = copies.get(body[key] as string);
					if (referred) body[key] = referred;
				}
				// The source chat already counts what these replies cost.
				delete body.usage;
				const [row] = storage.exec<{ seq: number }>(
					"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, ?, ?, ?) RETURNING seq",
					id,
					copy,
					event.at,
					event.type,
					JSON.stringify(body),
				);
				if (event.type === "turn.started")
					storage.run(
						"UPDATE turns SET first_seq = ? WHERE turn_id = ?",
						row!.seq,
						copy,
					);
			}
			insertMessages(
				id,
				messages.map((row) => ({ ...row, turnId: copies.get(row.turnId)! })),
			);
			if (summary) storage.put(`compaction:${id}`, summary);
			host.events.append(id, {
				type: "conversation.forked",
				turnId: copies.get(turnId)!,
				sourceConversationId: conversationId,
				sourceTitle,
				...(personalRead ? { personalRead: true as const } : {}),
			});
			created = host.events.append(id, {
				type: "conversation.updated",
				conversationId: id,
				title,
				tediId: host.conversationTediId(id),
			});
		});
		host.announceConversation(created);
		host.markPersonChats([userId]);
		host.flushPersonChatsSoon();
		return { conversationId: id };
	}

	return { rewindConversation, forkConversation };
}
