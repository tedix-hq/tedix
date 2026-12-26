/**
 * Takes billing figures out of a conversation saved before agents lost access
 * to them (Work 053c8403). It runs once per object, before anything reads the
 * stored history, so every reader, the model and a compaction see the same
 * text. Originals stay in this object's `withheld_records`, which nothing
 * serves.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	KEY_VALUE,
	quoted,
} from "@tedix/api-contract/utils/billing-read-counts";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import {
	callsBillingRead,
	holdsBillingFigure,
	holdsRoutingFigures,
	wasWithheld,
	withholdBillingFigures,
	withoutRoutingFigures,
	withoutWorkAnswerFigures,
	WITHHELD_ANSWER,
	WORK_ANSWER_MARKERS,
} from "@tedix/api-contract/utils/withheld-billing";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";

type Storage = Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync">;

/** Raised when the text filter gets stricter; originals are kept once. */
const DONE = "billing-figures-withheld:v4";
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
		? (withoutWorkAnswerFigures(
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

const CODE_RUNS_DONE = "billing-figures-withheld:code-runs:v1";
/** The same notice, in the form each column is read in. */
const CODE_RUN_NOTICES: Record<string, string> = {
	result: JSON.stringify(WITHHELD_ANSWER),
	logs: JSON.stringify([WITHHELD_ANSWER]),
	error: WITHHELD_ANSWER,
};
type CodeRunRow = Record<string, string | number | null>;

/**
 * Runs in the constructor of an agent's record of code it ran, before anything
 * reads it. A run that called a billing read loses its answers whole; any other
 * run loses the figures of an answer it quotes.
 */
export function withholdCodeRunFigures(storage: Storage): void {
	if (storage.kv.get(CODE_RUNS_DONE) || !tableExists(storage, "cm_executions"))
		return;
	storage.transactionSync(() => {
		const readers = new Set<string>();
		const clean = (
			table: "cm_executions" | "cm_log",
			columns: readonly string[],
			read: (row: CodeRunRow) => boolean,
		) => {
			// Row ids first, then one row at a time: a result can be large.
			for (const { at } of storage.sql
				.exec<{ at: number }>(`SELECT rowid AS at FROM ${table}`)
				.toArray()) {
				const row = storage.sql
					.exec<CodeRunRow>(`SELECT * FROM ${table} WHERE rowid = ?`, at)
					.one();
				const called = read(row);
				const changed = columns.flatMap((column) => {
					const saved = row[column];
					if (typeof saved !== "string") return [];
					const next = !called
						? withoutQuotedAnswers(saved)
						: /\d/.test(saved)
							? CODE_RUN_NOTICES[column]!
							: saved;
					return next === saved ? [] : [[column, next] as const];
				});
				if (!changed.length) continue;
				keepOriginal(storage, table, String(at), JSON.stringify(row));
				storage.sql.exec(
					`UPDATE ${table} SET ${changed.map(([column]) => `${column} = ?`).join(", ")} WHERE rowid = ?`,
					...changed.map(([, next]) => next),
					at,
				);
			}
		};
		clean("cm_log", ["result"], ({ execution_id, connector, method }) => {
			const called = callsBillingRead({ name: `${connector}.${method}` });
			if (called) readers.add(String(execution_id));
			return called;
		});
		clean(
			"cm_executions",
			["result", "error", "logs"],
			({ id, code }) =>
				readers.has(String(id)) ||
				callsBillingRead({ name: "run_code", arguments: { code } }),
		);
		storage.kv.put(CODE_RUNS_DONE, true);
	});
}

/** Runs in a conversation facet's constructor, before its history opens. */
export function withholdConversationFigures(storage: Storage): void {
	if (storage.kv.get(DONE)) return;
	storage.transactionSync(() => {
		scanConversationFigures(storage, false);
		storage.kv.put(DONE, true);
	});
}

/**
 * How much of a conversation one slice reads before the agent's other callers
 * go first. Time stands still while an object computes, so this counts text.
 */
const SLICE_CHARS = 250_000;
/** What an entry costs besides its text. */
const ENTRY_CHARS = 200;

/** How far a scan got, kept in the conversation so a timeout loses nothing. */
interface ScanProgress {
	after: number;
	state: ReadState;
	matched: number;
}

export interface FigureScan {
	/** Entries and copies that hold a figure, of the whole scan so far. */
	matched: number;
	done: boolean;
}

function scanConversationFigures(storage: Storage, countOnly: boolean): number {
	for (;;) {
		const { matched, done } = scanConversationSlice(storage, countOnly);
		if (done) return matched;
	}
}

/** One slice of a conversation. Call it in a transaction, until it is done. */
export function scanConversationSlice(
	storage: Storage,
	countOnly: boolean,
): FigureScan {
	if (!tableExists(storage, "pi_entries")) return { matched: 0, done: true };
	const progressKey = `billing-figures-scan:${countOnly ? "count" : "withhold"}`;
	const saved = storage.kv.get<ScanProgress>(progressKey);
	const state: ReadState = saved?.state ?? {
		conversation: false,
		turn: false,
		receipt: false,
	};
	let matched = saved?.matched ?? 0;
	let after = saved?.after ?? 0;
	let left = SLICE_CHARS;
	// One record at a time: a long conversation does not fit in the memory
	// this object shares with its siblings.
	for (;;) {
		const [entry] = storage.sql
			.exec<{ id: number; record: string }>(
				"SELECT id, record FROM pi_entries WHERE id > ? ORDER BY id LIMIT 1",
				after,
			)
			.toArray();
		if (!entry) break;
		if (left <= 0) {
			storage.kv.put(progressKey, { after, state, matched });
			return { matched, done: false };
		}
		const { id, record } = entry;
		after = id;
		left -= record.length + ENTRY_CHARS;
		// Before the first Work or billing answer there is nothing to take out.
		if (
			!state.conversation &&
			!state.receipt &&
			!WORK_ANSWER_MARKERS.some((marker) => record.includes(marker))
		)
			continue;
		const next = JSON.stringify(withheldEntry(JSON.parse(record), state));
		if (next === record) continue;
		matched++;
		if (countOnly) continue;
		keepOriginal(storage, "pi_entries", String(id), record);
		storage.sql.exec("UPDATE pi_entries SET record = ? WHERE id = ?", next, id);
	}
	if (saved) storage.kv.delete(progressKey);
	matched += scanCopies(storage, state, countOnly);
	return { matched, done: true };
}

/** The same for messages and results copied out of the entries table. */
function scanCopies(
	storage: Storage,
	state: ReadState,
	countOnly: boolean,
): number {
	if (!state.conversation && !state.receipt) return 0;
	let matched = 0;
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

/**
 * The cleaned value, where a changed part of a message loses its signature: it
 * covers the exact text it was issued for, and a provider refuses another.
 */
function unsigned(before: JsonValue, after: JsonValue): JsonValue {
	if (after === before || !after || typeof after !== "object") return after;
	if (!before || typeof before !== "object") return after;
	if (Array.isArray(after))
		return Array.isArray(before) && before.length === after.length
			? after.map((item, at) => unsigned(before[at]!, item))
			: after;
	if (after.type === "text" && typeof after.text === "string")
		return { type: "text", text: after.text };
	if (after.type === "thinking") return { type: "text", text: WITHHELD_ANSWER };
	return Object.fromEntries(
		Object.entries(after).map(([key, item]) => [
			key,
			unsigned((before as Record<string, JsonValue>)[key] ?? null, item),
		]),
	);
}

const withoutQuotes = (value: JsonValue) =>
	unsigned(value, withoutQuotedAnswers(value));

/** A saved column without quoted answers, in the form it was saved in. */
function cleanColumn(saved: string): string {
	if (/^\s*[[{]/.test(saved))
		try {
			const value = JSON.parse(saved) as JsonValue;
			const next = withoutQuotes(value);
			return next === value ? saved : JSON.stringify(next);
		} catch {
			// Not JSON after all: treat it as text.
		}
	return withoutQuotedAnswers(saved);
}

/**
 * Takes quoted billing answers out of these rows of any table of a chat's
 * store, whoever wrote them. Run it in the turn that found them.
 */
export function withholdQuotingRows(
	storage: Storage,
	table: string,
	keys: readonly string[],
): void {
	storage.transactionSync(() => {
		for (const key of keys) {
			if (table === KEY_VALUE) {
				const value = storage.kv.get<JsonValue>(key);
				if (value === undefined) continue;
				const next = withoutQuotes(value);
				if (next === value) continue;
				keepOriginal(storage, "kv", key, JSON.stringify(value));
				storage.kv.put(key, next);
				continue;
			}
			const [row] = storage.sql
				.exec<Record<string, SqlStorageValue>>(
					`SELECT * FROM ${quoted(table)} WHERE rowid = ?`,
					Number(key),
				)
				.toArray();
			const changed = Object.entries(row ?? {}).flatMap(([column, saved]) => {
				if (typeof saved !== "string") return [];
				const next = cleanColumn(saved);
				return next === saved ? [] : [[column, next] as const];
			});
			if (!changed.length) continue;
			keepOriginal(
				storage,
				table,
				key,
				table === "pi_entries" ? String(row!.record) : JSON.stringify(row),
			);
			storage.sql.exec(
				`UPDATE ${quoted(table)} SET ${changed.map(([column]) => `${quoted(column)} = ?`).join(", ")} WHERE rowid = ?`,
				...changed.map(([, next]) => next),
				Number(key),
			);
		}
	});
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

/** Kept originals of one conversation compared with what readers see now. */
export type KeptOriginals = Record<string, number>;

/** When an entry's first message was saved, or now when it does not say. */
function savedAt(record: string): string {
	const { model } = JSON.parse(record) as StoredEntry;
	const at = model?.find(({ timestamp }) => timestamp > 0)?.timestamp;
	return new Date(at ?? Date.now()).toISOString();
}

/**
 * One count per comparison, as `compareOriginals` does for the core store:
 * `gone` rows were deleted since, `unchanged` ones still show the original,
 * `broken` originals cannot restore theirs, and `missing` were not kept.
 */
export function compareConversationOriginals(storage: Storage): KeptOriginals {
	const kept: KeptOriginals = {};
	const add = (name: string) => {
		kept[name] = (kept[name] ?? 0) + 1;
	};
	const known = new Set<string>();
	if (tableExists(storage, "withheld_records"))
		for (const { key, source } of storage.sql
			.exec<{ key: string; source: string }>(
				"SELECT source_key AS key, source FROM withheld_records",
			)
			.toArray()) {
			known.add(`${source}:${key}`);
			add("conversation:originals");
			if (source !== "kv" && source !== "pi_entries") continue;
			const { record } = storage.sql
				.exec<{ record: string }>(
					"SELECT record FROM withheld_records WHERE source = ? AND source_key = ?",
					source,
					key,
				)
				.one();
			const value = source === "kv" ? storage.kv.get(key) : undefined;
			const shown =
				source === "kv"
					? value === undefined
						? undefined
						: JSON.stringify(value)
					: storage.sql
							.exec<{ record: string }>(
								"SELECT record FROM pi_entries WHERE id = ?",
								Number(key),
							)
							.toArray()[0]?.record;
			if (source !== "kv" && wasWithheld(record, savedAt(record)))
				add("conversation:broken");
			else if (shown === undefined) add("conversation:gone");
			else if (shown === record) add("conversation:unchanged");
		}
	if (!tableExists(storage, "pi_entries")) return kept;
	for (const { id } of storage.sql
		.exec<{ id: number }>("SELECT id FROM pi_entries ORDER BY id")
		.toArray()) {
		if (known.has(`pi_entries:${id}`)) continue;
		const { record } = storage.sql
			.exec<{ record: string }>(
				"SELECT record FROM pi_entries WHERE id = ?",
				id,
			)
			.one();
		if (wasWithheld(record, savedAt(record))) add("conversation:missing");
	}
	return kept;
}

/** The same for the parent's recent turns of one conversation. */
export function compareParentOriginals(
	storage: Storage,
	sessionKey: string,
): KeptOriginals {
	const kept: KeptOriginals = {};
	if (!tableExists(storage, "session_entries")) return kept;
	const originals = tableExists(storage, "withheld_records");
	const add = (name: string) => {
		kept[name] = (kept[name] ?? 0) + 1;
	};
	for (const { id, content, ts } of storage.sql
		.exec<{ id: string; content: string; ts: number }>(
			"SELECT id, content, ts FROM session_entries WHERE session_key = ?",
			sessionKey,
		)
		.toArray()) {
		const at = new Date(ts).toISOString();
		const [original] = originals
			? storage.sql
					.exec<{ record: string }>(
						"SELECT record FROM withheld_records WHERE source = 'session_entries' AND source_key = ?",
						id,
					)
					.toArray()
			: [];
		if (!original) {
			if (wasWithheld(content, at)) add("recent_turns:missing");
			continue;
		}
		add("recent_turns:originals");
		if (wasWithheld(original.record, at)) add("recent_turns:broken");
		else if (original.record === content) add("recent_turns:unchanged");
	}
	return kept;
}
