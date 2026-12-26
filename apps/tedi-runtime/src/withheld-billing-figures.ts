/**
 * Takes billing figures out of a conversation saved before agents lost access
 * to them (Work 053c8403). It runs once per object, before anything reads the
 * stored history, so every reader, the model and a compaction see the same
 * text. Originals stay in this object's `withheld_records`, which nothing
 * serves.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	callsBillingRead,
	holdsBillingFigure,
	holdsRoutingFigures,
	ROUTING_RECEIPT_MARKERS,
	withholdBillingFigures,
	withoutRoutingFigures,
	WITHHELD_ANSWER,
} from "@tedix/api-contract/utils/withheld-billing";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

type Storage = Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync">;

/** Raised when the text filter gets stricter; originals are kept once. */
const DONE = "billing-figures-withheld:v2";
const WITHHELD_SUMMARY =
	"The summary of earlier messages in this conversation is withheld because it could contain billing figures. Ask the person to repeat anything you need from before.";
/** Stored values that copy messages out of the entries table. */
const COPIED_MESSAGES = ["pi-protected-head:v1", "pi-compaction-bridge:"];
const COPIED_RESULTS = "facet-submission-result:";

/**
 * Whether the conversation, and its current turn, have read figures, and
 * whether it has read a Work or Home answer with an old routing receipt.
 */
interface ReadState {
	conversation: boolean;
	turn: boolean;
	receipt: boolean;
}

interface StoredEntry {
	kind?: string;
	model?: Message[];
	data?: unknown;
}

const plain = <T>(value: T): T =>
	withholdBillingFigures(value as JsonValue) as T;

/** After a read in the same turn, any number may be a figure. */
function answerText(saved: string, state: ReadState): string {
	const text = state.receipt ? withoutRoutingFigures(saved) : saved;
	if (!state.conversation) return text;
	return (state.turn ? /\d/.test(text) : holdsBillingFigure(text))
		? WITHHELD_ANSWER
		: text;
}

function withheldAssistant(
	message: AssistantMessage,
	state: ReadState,
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	for (const part of message.content) {
		if (part.type === "toolCall") {
			if (callsBillingRead(part)) state.conversation = state.turn = true;
			content.push(
				state.conversation
					? { ...part, arguments: plain(part.arguments) }
					: part,
			);
		} else if (!state.conversation && !state.receipt) content.push(part);
		else if (part.type === "text") {
			const text = answerText(part.text, state);
			// A provider's signature covers the exact text it was issued for.
			content.push(text === part.text ? part : { type: "text", text });
		} else if (answerText(part.thinking, state) === part.thinking)
			content.push(part);
	}
	return {
		...message,
		content: content.length
			? content
			: [{ type: "text", text: WITHHELD_ANSWER }],
	};
}

function withheldMessage(message: Message, state: ReadState): Message {
	if (message.role === "user") {
		state.turn = false;
		return message;
	}
	if (message.role === "assistant") return withheldAssistant(message, state);
	if (message.role !== "toolResult") return message;
	// Other results in a conversation that only read a receipt may hold a
	// customer's own costs, so they stay.
	const receipt = holdsRoutingFigures(JSON.stringify(message));
	state.receipt ||= receipt;
	if (!state.conversation && !receipt) return message;
	const saved = receipt
		? (withoutRoutingFigures(
				message as unknown as JsonValue,
			) as unknown as typeof message)
		: message;
	return {
		...(state.conversation ? plain(saved) : saved),
		content: saved.content.map((part) =>
			part.type === "text"
				? { type: "text" as const, text: answerText(part.text, state) }
				: part,
		),
	};
}

function withheldEntry<T extends StoredEntry>(entry: T, state: ReadState): T {
	if (!entry.model) return entry;
	if (entry.kind !== "pi.compaction") {
		const model = entry.model.map((message) => withheldMessage(message, state));
		if (state.conversation)
			return { ...plain({ ...entry, model: undefined }), model };
		return state.receipt ? { ...entry, model } : entry;
	}
	if (!state.conversation)
		return state.receipt
			? (withoutRoutingFigures(entry as unknown as JsonValue) as unknown as T)
			: entry;
	return {
		...entry,
		model: entry.model.map((message) => {
			if (message.role !== "user") return message;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("");
			// The marker finds the messages kept beside this summary.
			const marker = text.match(/\[tedix-compaction:\d+\]/)?.[0];
			return {
				...message,
				content: marker ? `${marker}\n${WITHHELD_SUMMARY}` : WITHHELD_SUMMARY,
			};
		}),
	};
}

function tableExists(storage: Storage, name: string): boolean {
	return (
		storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
				name,
			)
			.toArray().length > 0
	);
}

function keepOriginal(
	storage: Storage,
	source: string,
	key: string,
	record: string,
): void {
	storage.sql.exec(`CREATE TABLE IF NOT EXISTS withheld_records (
		source TEXT NOT NULL,
		source_key TEXT NOT NULL,
		record TEXT NOT NULL,
		withheld_at TEXT NOT NULL,
		PRIMARY KEY (source, source_key)
	)`);
	storage.sql.exec(
		"INSERT OR IGNORE INTO withheld_records (source, source_key, record, withheld_at) VALUES (?, ?, ?, ?)",
		source,
		key,
		record,
		new Date().toISOString(),
	);
}

export function countWithheldRecords(storage: Storage): number {
	return tableExists(storage, "withheld_records")
		? storage.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM withheld_records")
				.one().n
		: 0;
}

/** What an entry that read figures must contain. */
const READ_MARKERS = [...BILLING_FIGURE_TOOLS, ...ROUTING_RECEIPT_MARKERS];

/** Runs in a conversation facet's constructor, before its history opens. */
export function withholdConversationFigures(storage: Storage): void {
	if (storage.kv.get(DONE)) return;
	storage.transactionSync(() => {
		scanConversationFigures(storage, false);
		storage.kv.put(DONE, true);
	});
}

export function scanConversationFigures(
	storage: Storage,
	countOnly: boolean,
): number {
	if (!tableExists(storage, "pi_entries")) return 0;
	const [first] = storage.sql
		.exec<{ id: number | null }>(
			`SELECT min(id) AS id FROM pi_entries WHERE ${READ_MARKERS.map(() => "instr(record, ?) > 0").join(" OR ")}`,
			...READ_MARKERS,
		)
		.toArray();
	if (!first?.id) return 0;

	let matched = 0;
	const state: ReadState = {
		conversation: false,
		turn: false,
		receipt: false,
	};
	// Ids first, then one record at a time: a long conversation does not
	// fit in the memory this object shares with its siblings.
	for (const { id } of storage.sql
		.exec<{ id: number }>(
			"SELECT id FROM pi_entries WHERE id >= ? ORDER BY id",
			first.id,
		)
		.toArray()) {
		const { record } = storage.sql
			.exec<{ record: string }>(
				"SELECT record FROM pi_entries WHERE id = ?",
				id,
			)
			.one();
		const next = JSON.stringify(withheldEntry(JSON.parse(record), state));
		if (next === record) continue;
		matched++;
		if (countOnly) continue;
		keepOriginal(storage, "pi_entries", String(id), record);
		storage.sql.exec("UPDATE pi_entries SET record = ? WHERE id = ?", next, id);
	}
	if (!state.conversation && !state.receipt) return matched;

	for (const prefix of COPIED_MESSAGES)
		for (const [key, value] of [...storage.kv.list<unknown>({ prefix })]) {
			const next = withheldCopy(value, state);
			if (JSON.stringify(next) === JSON.stringify(value)) continue;
			matched++;
			if (countOnly) continue;
			keepOriginal(storage, "kv", key, JSON.stringify(value));
			storage.kv.put(key, next);
		}
	for (const [key, value] of [
		...storage.kv.list<unknown>({ prefix: COPIED_RESULTS }),
	]) {
		const cleaned = withoutRoutingFigures(value as JsonValue);
		const next = state.conversation ? plain(cleaned) : cleaned;
		if (next === value) continue;
		matched++;
		if (countOnly) continue;
		keepOriginal(storage, "kv", key, JSON.stringify(value));
		storage.kv.put(key, next);
	}
	return matched;
}

/** The kept start of a conversation, or the messages beside a summary. */
function withheldCopy(value: unknown, read: ReadState): unknown {
	const messages = (list: Message[], state: ReadState) =>
		list.map((message) => withheldMessage(message, state));
	const fresh = (): ReadState => ({ ...read, turn: false });
	if (Array.isArray(value)) return messages(value, fresh());
	const copy = value as {
		head?: Message[];
		tail?: Message[];
		tailEntries?: StoredEntry[];
	};
	const entries = fresh();
	const rest = fresh();
	return {
		...copy,
		...(copy.head ? { head: messages(copy.head, rest) } : {}),
		...(copy.tail ? { tail: messages(copy.tail, rest) } : {}),
		...(copy.tailEntries
			? {
					tailEntries: copy.tailEntries.map((entry) =>
						withheldEntry(entry, entries),
					),
				}
			: {}),
	};
}

/**
 * The parent's own copies of one conversation: its recent turns, and replies
 * waiting for the daily log. `replies` are the originals already withheld.
 */
export function withholdParentCopies(
	storage: Storage,
	input: {
		sessionKey: string;
		sinceMs: number;
		figuresSinceMs: number | null;
		replies: WithheldReply[];
		countOnly?: boolean;
	},
): number {
	let withheld = 0;
	const said = new Map(
		input.replies.map(({ text, shown }) => [text.trim(), shown]),
	);
	storage.transactionSync(() => {
		if (tableExists(storage, "session_entries"))
			for (const row of storage.sql
				.exec<{ id: string; type: string; content: string; ts: number }>(
					"SELECT id, type, content, ts FROM session_entries WHERE session_key = ? AND ts >= ? AND (role != 'user' OR type != 'message')",
					input.sessionKey,
					input.sinceMs,
				)
				.toArray()) {
				const figures =
					input.figuresSinceMs !== null && row.ts >= input.figuresSinceMs;
				const next =
					figures && row.type !== "message"
						? WITHHELD_SUMMARY
						: (said.get(row.content.trim()) ??
							withheldReply(
								row.content,
								figures && holdsBillingFigure(row.content),
							));
				if (next === row.content) continue;
				withheld++;
				if (input.countOnly) continue;
				keepOriginal(storage, "session_entries", row.id, row.content);
				storage.sql.exec(
					"UPDATE session_entries SET content = ? WHERE id = ?",
					next,
					row.id,
				);
			}
		for (const [key, value] of [
			...storage.kv.list<{ content?: string }>({
				prefix: "memory:daily:entry:",
			}),
		]) {
			const text = value.content;
			if (!text) continue;
			const content = withoutReplies(text, input.replies);
			if (content === text) continue;
			withheld++;
			if (input.countOnly) continue;
			keepOriginal(storage, "kv", key, JSON.stringify(value));
			storage.kv.put(key, {
				...value,
				content,
			});
		}
		const recent = storage.kv.get<{ content: string }[]>("memory:daily:recent");
		const next = recent?.map((entry) => ({
			...entry,
			content: withoutReplies(entry.content, input.replies),
		}));
		if (next?.some((entry, at) => entry.content !== recent![at]!.content)) {
			withheld++;
			if (input.countOnly) return;
			keepOriginal(
				storage,
				"kv",
				`memory:daily:recent:${Date.now()}`,
				JSON.stringify(recent),
			);
			storage.kv.put("memory:daily:recent", next);
		}
	});
	return withheld;
}

/** Characters of a reply that a daily log entry keeps. */
const DAILY_ENTRY_CHARS = 4_000;

/** A reply that was withheld, and what readers see in its place. */
export interface WithheldReply {
	text: string;
	shown: string;
}

/** What a saved reply becomes, by whether its conversation read figures. */
export function withheldReply(text: string, figures: boolean): string {
	return figures ? WITHHELD_ANSWER : withoutRoutingFigures(text);
}

/** A daily log's text with each withheld reply replaced. */
export function withoutReplies(
	text: string,
	replies: readonly WithheldReply[],
) {
	let next = text;
	for (const reply of replies) {
		const saved = reply.text.slice(0, DAILY_ENTRY_CHARS).trim();
		// A very short reply ("10") could match unrelated text.
		if (saved.length >= 20)
			next = next
				.split(saved)
				.join(reply.shown.slice(0, DAILY_ENTRY_CHARS).trim());
	}
	return next;
}
