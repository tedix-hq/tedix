import {
	BILLING_FIGURE_TOOLS,
	BILLING_FIGURES_PATH,
	WIDER_SCOPE_FIGURE_TOOLS,
} from "@tedix/api-contract/utils/billing-figure-tools";
import type { WorkspaceStorage } from "./runtime";

/**
 * Chats used to keep the billing figures an answer read, and everyone who can
 * open the chat could read them. This takes those answers out of every table a
 * reader, the model, search or a move uses. The original rows stay in
 * `withheld_records`, which nothing serves, so no history is destroyed.
 */
export const WITHHELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS withheld_records (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	conversation_id TEXT NOT NULL,
	turn_id TEXT,
	source TEXT NOT NULL,
	source_key TEXT NOT NULL,
	record TEXT NOT NULL,
	withheld_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS withheld_records_conversation ON withheld_records(conversation_id);
`;

export const WITHHELD_ANSWER = `This answer used billing figures, so it is no longer shown in the chat. People with billing access can see them on [Usage](${BILLING_FIGURES_PATH}).`;
const WITHHELD_SUMMARY =
	"The summary of earlier messages in this conversation is withheld because it could contain billing figures. Ask the person to repeat anything you need from before.";

const BILLING_READS = [...BILLING_FIGURE_TOOLS, "usage.limits"];
/** The first store version whose chats no longer held a listed read's figures. */
const FIRST_WITHHELD_VERSION = 11;
// Mixed Work and Home reads are safe when they only returned status. Match
// the old receipt inside the result rather than every call of those tools.
const ROUTING_RECEIPT_MARKERS = [
	"Runner choice:",
	"Allowance pacing chose",
	"expectedCostUsd",
	"estimatedCostUsd",
	"remainingUsd",
	"settledCharge",
];
/** A share, an amount of money, or a count of credits or tokens. */
const FIGURE =
	/\d\s?%|[$€£]\s?\d|\d\s?(?:[KMB]\s?)?(?:USD|EUR|credits?|tokens?)\b/i;

type Json = Record<string, unknown>;
interface EventRow {
	seq: number;
	type: string;
	body: string;
}

/** What an event becomes: the same event without figures, or null to take it out. */
function withoutFigures(body: Json, notice: () => string): Json | null {
	switch (body.type) {
		case "assistant.delta":
		case "assistant.done":
			return { ...body, text: notice() };
		case "step.started": {
			const { input: _input, ...step } = body;
			return step;
		}
		case "step.finished": {
			const {
				result: _result,
				summary: _summary,
				detail: _detail,
				error: _error,
				...step
			} = body;
			return step;
		}
		// Tables, charts and pictures the answer drew.
		case "view.shown":
		case "image.shown":
			return null;
		case "work.offer":
			return FIGURE.test(JSON.stringify(body)) ? null : body;
		case "approval.requested":
		case "approval.restaged": {
			if (!FIGURE.test(JSON.stringify(body.input ?? null))) return body;
			const { input: _input, ...request } = body;
			return request;
		}
		default:
			return body;
	}
}

function seededTurns(storage: WorkspaceStorage, reads: readonly string[]) {
	const mentions = (column: string) =>
		`(${reads.map(() => `instr(${column}, ?) > 0`).join(" OR ")})`;
	const turns = new Map<string, Set<string>>();
	for (const { conversation_id, turn_id } of [
		...storage.exec<{ conversation_id: string; turn_id: string }>(
			`SELECT DISTINCT conversation_id, turn_id FROM events
			 WHERE type IN ('step.started', 'step.finished') AND turn_id IS NOT NULL AND ${mentions("body")}`,
			...reads,
		),
		...storage.exec<{ conversation_id: string; turn_id: string }>(
			`SELECT DISTINCT conversation_id, turn_id FROM messages
			 WHERE ${mentions("message")} AND json_extract(message, '$.role') != 'user'`,
			...reads,
		),
		...(reads.includes("usage.limits")
			? storage.exec<{ conversation_id: string; turn_id: string }>(
					"SELECT DISTINCT conversation_id, turn_id FROM binding_calls WHERE tool = 'usage.limits'",
				)
			: []),
		...storage.exec<{ conversation_id: string; turn_id: string }>(
			`SELECT DISTINCT conversation_id, turn_id FROM binding_calls
			 WHERE result IS NOT NULL AND ${mentions("result")}`,
			...reads,
		),
	]) {
		const seen = turns.get(conversation_id) ?? new Set();
		turns.set(conversation_id, seen.add(turn_id));
	}
	return turns;
}

/**
 * Run once per store, inside the schema upgrade's transaction. A store that
 * already withheld the first list looks only for the reads added since: its
 * newer `usage.limits` answers hold a link, not figures.
 */
export function withholdStoredBillingFigures(
	storage: WorkspaceStorage,
	fromVersion: number,
): void {
	const reads = [
		...ROUTING_RECEIPT_MARKERS,
		...(fromVersion < FIRST_WITHHELD_VERSION
			? BILLING_READS
			: fromVersion < 12
				? WIDER_SCOPE_FIGURE_TOOLS
				: []),
	];
	const now = new Date().toISOString();
	const keep = (
		conversationId: string,
		turnId: string | null,
		source: string,
		key: string | number,
		record: string,
	) =>
		storage.run(
			"INSERT INTO withheld_records (conversation_id, turn_id, source, source_key, record, withheld_at) VALUES (?, ?, ?, ?, ?, ?)",
			conversationId,
			turnId,
			source,
			String(key),
			record,
			now,
		);
	const events = (turnId: string) =>
		storage.exec<EventRow>(
			"SELECT seq, type, body FROM events WHERE turn_id = ? ORDER BY seq",
			turnId,
		);

	function repeatsFigures(turnId: string, text: string | null) {
		const said = events(turnId).map(({ body }) => {
			const event = JSON.parse(body) as Json;
			if (event.type === "assistant.delta") return String(event.text ?? "");
			if (event.type === "step.finished" || event.type === "view.shown")
				return ` ${JSON.stringify([event.result, event.summary, event.detail, event.toolResult])} `;
			return "";
		});
		return FIGURE.test(`${text ?? ""} ${said.join("")}`);
	}

	function withhold(conversationId: string, turnId: string) {
		let noticed = false;
		// One notice per reply: a live reply is many deltas, then its whole text.
		const first = () => {
			if (noticed) return "";
			noticed = true;
			return WITHHELD_ANSWER;
		};
		for (const row of events(turnId)) {
			const body = JSON.parse(row.body) as Json;
			const next = withoutFigures(
				body,
				row.type === "assistant.done" ? () => WITHHELD_ANSWER : first,
			);
			if (next === body) continue;
			keep(conversationId, turnId, "events", row.seq, row.body);
			if (next)
				storage.run(
					"UPDATE events SET body = ? WHERE seq = ?",
					JSON.stringify(next),
					row.seq,
				);
			else storage.run("DELETE FROM events WHERE seq = ?", row.seq);
		}

		let answered = false;
		for (const row of storage.exec<{ seq: number; message: string }>(
			"SELECT seq, message FROM messages WHERE conversation_id = ? AND turn_id = ? ORDER BY seq",
			conversationId,
			turnId,
		)) {
			const message = JSON.parse(row.message) as Json;
			if (message.role === "user") continue;
			keep(conversationId, turnId, "messages", row.seq, row.message);
			// The model keeps one reply for the turn; its calls and results go.
			if (message.role === "assistant" && !answered) {
				answered = true;
				storage.run(
					"UPDATE messages SET message = ? WHERE seq = ?",
					JSON.stringify({
						...message,
						content: [{ type: "text", text: WITHHELD_ANSWER }],
						stopReason: "stop",
					}),
					row.seq,
				);
			} else storage.run("DELETE FROM messages WHERE seq = ?", row.seq);
		}

		for (const { text } of storage.exec<{ text: string }>(
			"SELECT text FROM turns WHERE turn_id = ? AND text IS NOT NULL",
			turnId,
		)) {
			keep(conversationId, turnId, "turns", turnId, text);
			storage.run(
				"UPDATE turns SET text = ? WHERE turn_id = ?",
				WITHHELD_ANSWER,
				turnId,
			);
		}
		for (const call of storage.exec<{ call_key: string; result: string }>(
			"SELECT call_key, result FROM binding_calls WHERE turn_id = ? AND result IS NOT NULL",
			turnId,
		)) {
			keep(conversationId, turnId, "binding_calls", call.call_key, call.result);
			storage.run(
				"UPDATE binding_calls SET result = NULL WHERE turn_id = ? AND call_key = ?",
				turnId,
				call.call_key,
			);
		}
	}

	for (const [conversationId, seeds] of seededTurns(storage, reads)) {
		let read = false;
		for (const turn of storage.exec<{ turn_id: string; text: string | null }>(
			"SELECT turn_id, text FROM turns WHERE conversation_id = ? ORDER BY started_at, rowid",
			conversationId,
		)) {
			const seeded = seeds.delete(turn.turn_id);
			read ||= seeded;
			// A later answer in the chat may repeat what the model had read.
			if (seeded || (read && repeatsFigures(turn.turn_id, turn.text)))
				withhold(conversationId, turn.turn_id);
		}
		for (const turnId of seeds) withhold(conversationId, turnId);

		const key = `compaction:${conversationId}`;
		const summary = storage.get<string>(key);
		if (summary !== undefined) {
			keep(conversationId, null, "compaction", key, summary);
			storage.put(key, WITHHELD_SUMMARY);
		}
	}
}
