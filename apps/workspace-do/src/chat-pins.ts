/**
 * Pinned messages of a chat: a short list everyone who can open the chat sees.
 * Pinning adds no message and sends no notification. The text shown is read
 * from the chat each time, so a removed message takes its pin with it and a
 * message the viewer may not read is left out.
 */
import {
	CHAT_PIN_LIMIT,
	type WorkspaceChatPin,
	type WorkspaceChatPinChange,
	type WorkspaceChatPinTarget,
	WorkspaceChatPinTargetSchema,
} from "@tedix/api-contract/schemas/workspace-chat-pins";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent } from "./wire-events";

const EXCERPT_CHARS = 160;

interface PinRow {
	turn_id: string;
	part: "message" | "reply";
	message_id: string;
	note: string;
	pinned_by: string;
	pinned_at: string;
}

type PinEvents = Pick<SqlEventLedger, "ofTurn">;

/** The event that carries the text of the message a pin points at. */
export function pinnedMessageEvent(
	events: PinEvents,
	conversationId: string,
	{ turnId, part, messageId }: WorkspaceChatPinTarget,
): WireEvent | undefined {
	const found = messageId
		? part === "message"
			? events
					.ofTurn(turnId, "message.read")
					.find(
						(event) =>
							event.type === "message.read" && event.messageId === messageId,
					)
			: undefined
		: events
				.ofTurn(turnId, part === "reply" ? "assistant.done" : "turn.started")
				.at(-1);
	return found?.conversationId === conversationId ? found : undefined;
}

export function pinnedText(event: WireEvent): string {
	const text =
		"displayText" in event && typeof event.displayText === "string"
			? event.displayText
			: "text" in event && typeof event.text === "string"
				? event.text
				: "";
	return text
		.split("\n")
		.map(markdownLineToPlainText)
		.filter(Boolean)
		.join(" ");
}

export function setChatPin(
	store: WorkspaceStorage,
	events: PinEvents,
	userId: string,
	conversationId: string,
	{ turnId, part, messageId, note }: WorkspaceChatPinChange,
	now = new Date(),
): void {
	const key = [conversationId, turnId, part, messageId ?? ""] as const;
	const where =
		"conversation_id = ? AND turn_id = ? AND part = ? AND message_id = ?";
	if (note === null) {
		store.run(`DELETE FROM chat_pins WHERE ${where}`, ...key);
		return;
	}
	const event = pinnedMessageEvent(events, conversationId, {
		turnId,
		part,
		messageId,
	});
	if (!event || !pinnedText(event))
		throw new Error("That message is no longer in this chat.");
	// A new note keeps who pinned it first and when.
	if (store.exec(`SELECT 1 FROM chat_pins WHERE ${where}`, ...key).length) {
		store.run(`UPDATE chat_pins SET note = ? WHERE ${where}`, note, ...key);
		return;
	}
	const [count] = store.exec<{ total: number }>(
		"SELECT COUNT(*) AS total FROM chat_pins WHERE conversation_id = ?",
		conversationId,
	);
	if ((count?.total ?? 0) >= CHAT_PIN_LIMIT)
		throw new Error(
			`This chat has ${CHAT_PIN_LIMIT} pinned messages. Unpin one first.`,
		);
	store.run(
		"INSERT INTO chat_pins (conversation_id, turn_id, part, message_id, note, pinned_by, pinned_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		...key,
		note,
		userId,
		now.toISOString(),
	);
}

/** The chat's pins, newest first, as this viewer may read them. */
export async function listChatPins(
	store: WorkspaceStorage,
	events: PinEvents,
	conversationId: string,
	visible: (events: WireEvent[]) => Promise<WireEvent[]>,
): Promise<WorkspaceChatPin[]> {
	const pins = store
		.exec<PinRow>(
			"SELECT turn_id, part, message_id, note, pinned_by, pinned_at FROM chat_pins WHERE conversation_id = ? ORDER BY pinned_at DESC, rowid DESC",
			conversationId,
		)
		.flatMap((row) => {
			const target = {
				turnId: row.turn_id,
				part: row.part,
				...(row.message_id ? { messageId: row.message_id } : {}),
			};
			const event = pinnedMessageEvent(events, conversationId, target);
			return event ? [{ row, target, event }] : [];
		});
	const readable = new Set(
		(await visible(pins.map(({ event }) => event))).map(({ seq }) => seq),
	);
	return pins.flatMap(({ row, target, event }) => {
		if (!readable.has(event.seq)) return [];
		const text = pinnedText(event);
		return [
			{
				...target,
				note: row.note,
				excerpt:
					text.length > EXCERPT_CHARS
						? `${text.slice(0, EXCERPT_CHARS)}…`
						: text,
				pinnedBy: row.pinned_by,
				pinnedAt: row.pinned_at,
			},
		];
	});
}

/** A tool's name for one pin. */
export const chatPinId = ({
	turnId,
	part,
	messageId,
}: WorkspaceChatPinTarget) => JSON.stringify([turnId, part, messageId ?? ""]);

export function chatPinTarget(id: unknown): WorkspaceChatPinTarget | null {
	try {
		const [turnId, part, messageId] = JSON.parse(String(id)) as unknown[];
		const target = WorkspaceChatPinTargetSchema.safeParse({
			turnId,
			part,
			...(messageId ? { messageId } : {}),
		});
		return target.success ? target.data : null;
	} catch {
		return null;
	}
}

/** The newest message of the chat with these words, outside the asking turn. */
export function findPinnableMessage(
	store: WorkspaceStorage,
	conversationId: string,
	askingTurnId: string,
	words: string,
	from?: "person" | "reply",
): WorkspaceChatPinTarget | null {
	const needle = words.replace(/\s+/g, " ").trim().toLowerCase();
	const rows = store.exec<{ turn_id: string; type: string; body: string }>(
		"SELECT turn_id, type, body FROM events WHERE conversation_id = ? AND turn_id IS NOT NULL AND turn_id != ? AND type IN ('turn.started', 'message.read', 'assistant.done') ORDER BY seq DESC",
		conversationId,
		askingTurnId,
	);
	for (const row of rows) {
		const reply = row.type === "assistant.done";
		if (from && reply !== (from === "reply")) continue;
		const event = JSON.parse(row.body) as WireEvent;
		if (!pinnedText(event).toLowerCase().includes(needle)) continue;
		return {
			turnId: row.turn_id,
			part: reply ? "reply" : "message",
			...(event.type === "message.read" ? { messageId: event.messageId } : {}),
		};
	}
	return null;
}
