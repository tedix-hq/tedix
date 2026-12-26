import {
	BILLING_FIGURE_TOOLS,
	WIDER_SCOPE_FIGURE_TOOLS,
} from "@tedix/api-contract/utils/billing-figure-tools";
import {
	holdsPlanShare,
	holdsSplitReading,
} from "@tedix/api-contract/utils/split-billing-readings";
import {
	BILLING_FIGURE as FIGURE,
	ROUTING_RECEIPT_MARKERS,
	WITHHELD_ANSWER,
} from "@tedix/api-contract/utils/withheld-billing";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import type { WorkspaceStorage } from "./runtime";
import { firstMessageTitle } from "./workspace-conversation-title";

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

const WITHHELD_SUMMARY =
	"The summary of earlier messages in this conversation is withheld because it could contain billing figures. Ask the person to repeat anything you need from before.";

const BILLING_READS = [...BILLING_FIGURE_TOOLS, "usage.limits"];
/** The first store version whose chats no longer held a listed read's figures. */
const FIRST_WITHHELD_VERSION = 11;
/**
 * Version 13 looked for the words of a routing receipt. It withheld answers
 * that read a receipt without figures and missed notes that quote one in plain
 * words. Version 14 reads what each Work answer says instead.
 */
const RECEIPT_WORDS_VERSION = 13;
/**
 * Version 14 judged each line alone, so it put back, or never withheld, answers
 * with a plan heading on one line and the share on another. Version 15 judges
 * every Work answer again, with its lines and the rest of the turn together.
 */
const SINGLE_LINE_VERSION = 14;
/** One upgrade stamps its records and its version within this time. */
const UPGRADE_MS = 60_000;

/** `work.get`, or a Work tool that a tedi called: `tedix.get_work_item`. */
const WORK_TOOL = /(?:^|[\s._])work(?:[._]|$)/;
/** Work read under another tool's name, or returned by a script. */
const WORK_RESULT = new RegExp(
	[
		...ROUTING_RECEIPT_MARKERS,
		"workItemId",
		"work_item",
		"work_comment",
		"attempt_report",
		"dispatch_(?:note|reason)",
		"external_agent_run",
		"/work/items/",
		"comments\\W{1,8}\\[",
	].join("|"),
);
/** What a turn that read Work holds somewhere; `savesWorkFigures` decides. */
const WORK_HINTS = [
	...ROUTING_RECEIPT_MARKERS,
	"work.",
	"workItem",
	"work_",
	"/work/items/",
	"attempt_report",
	"dispatch_",
	"external_agent_run",
	"comments",
];
const WORK_IN_CODE = /\bwork\.\w+\s*\(/;
const CUT_RESULT = /more characters not shown$/;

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

const holdsWorkFigure = (value: unknown) => withoutWorkFigures(value) !== value;

/** Every text in a saved value, also inside JSON that was saved as text. */
function textsIn(value: unknown): string[] {
	if (typeof value === "string") {
		if (/^\s*[[{]/.test(value))
			try {
				return textsIn(JSON.parse(value));
			} catch {
				// Text, or JSON that was cut.
			}
		return [value];
	}
	return value && typeof value === "object"
		? Object.values(value).flatMap(textsIn)
		: [];
}

/** Any share, amount or count of credits, also written in words. */
const SAID_FIGURE = new RegExp(
	`${FIGURE.source}|\\d\\s?(?:percent|(?:percentage )?points)\\b`,
	"i",
);
/** An exact number, such as a share with decimals: not a version or a name. */
const EXACT_NUMBER =
	/(?<![\w./-])(?:\d{2,}[.,]\d+|\d[.,]\d{2,})(?![\w-]|[.,]\d)/g;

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
 * Whether a turn saved a Work answer that quotes a figure. A Work call's own
 * saved result decides. A script's result can mix in a customer's costs, so it
 * counts only when no whole Work result was kept.
 */
function savesWorkFigures(storage: WorkspaceStorage, turnId: string): boolean {
	const journaled = new Set<string>();
	const read: string[] = [];
	for (const call of storage.exec<{
		call_key: string;
		tool: string;
		result: string;
	}>(
		"SELECT call_key, tool, result FROM binding_calls WHERE turn_id = ? AND result IS NOT NULL",
		turnId,
	)) {
		if (!WORK_TOOL.test(call.tool) && !WORK_RESULT.test(call.result)) continue;
		if (holdsWorkFigure(call.result)) return true;
		read.push(...textsIn(call.result));
		journaled.add(call.call_key);
	}

	const tools = new Map<unknown, string>();
	const mixed: unknown[] = [];
	let answers = journaled.size;
	let missing = false;
	let readsWork = answers > 0;
	for (const { body } of storage.exec<{ body: string }>(
		"SELECT body FROM events WHERE turn_id = ? AND type IN ('step.started', 'step.finished', 'view.shown') ORDER BY seq",
		turnId,
	)) {
		const event = JSON.parse(body) as Json;
		if (event.type === "view.shown") {
			mixed.push(event.toolResult);
			continue;
		}
		if (event.type === "step.started") {
			const input = (event.input ?? {}) as Json;
			tools.set(event.stepId, `${event.tool ?? ""} ${input.tool ?? ""}`);
			if (event.tool === "run_code")
				readsWork ||= WORK_IN_CODE.test(String(input.code ?? ""));
			// A note the chat wrote can repeat a reading.
			if (event.tool === "work.comment" && holdsWorkFigure(input.body))
				return true;
			continue;
		}
		const tool = tools.get(event.stepId) ?? String(event.tool ?? "");
		const saved = [event.result, event.summary, event.detail, event.error];
		if (tool.startsWith("run_code")) mixed.push(saved);
		else if (
			WORK_TOOL.test(tool) ||
			saved.some((text) => typeof text === "string" && WORK_RESULT.test(text))
		) {
			if (holdsWorkFigure(saved)) return true;
			read.push(...textsIn(saved));
			answers++;
			missing ||=
				!journaled.has(String(event.stepId)) &&
				(event.status === "unknown" || CUT_RESULT.test(String(event.result)));
		}
	}
	const replies: string[] = [];
	for (const { message } of storage.exec<{ message: string }>(
		`SELECT message FROM messages WHERE turn_id = ? AND json_extract(message, '$.role') != 'user'
		 UNION ALL SELECT json_object('role', 'assistant', 'content', text) FROM turns WHERE turn_id = ? AND text IS NOT NULL`,
		turnId,
		turnId,
	)) {
		const { role, content } = JSON.parse(message) as Json;
		mixed.push(content);
		if (role === "assistant")
			for (const part of Array.isArray(content) ? content : [content])
				if (typeof part === "string") replies.push(part);
				else if (typeof part?.text === "string") replies.push(part.text);
		if (!answers || missing)
			readsWork ||= WORK_IN_CODE.test(message) || WORK_RESULT.test(message);
	}
	// A turn that read Work can give a reading only when its answers and its
	// reply are read together.
	if (
		answers &&
		(holdsSplitReading([...read, ...replies]) ||
			[...replies, ...textsIn(mixed)].some(holdsPlanShare))
	)
		return true;
	if (answers && !missing) return false;
	readsWork ||= missing;
	return (
		(readsWork ||
			mixed.some((value) => WORK_RESULT.test(JSON.stringify(value) ?? ""))) &&
		mixed.some(holdsWorkFigure)
	);
}

/** Puts the rows that the version 13 upgrade withheld back, to be judged again. */
function restoreReceiptTurns(
	storage: WorkspaceStorage,
	appliedAt: string,
): Set<string> {
	const restored = new Set<string>();
	const first = new Date(Date.parse(appliedAt) - UPGRADE_MS).toISOString();
	for (const row of storage.exec<{
		id: number;
		turn_id: string | null;
		source: string;
		source_key: string;
	}>(
		`SELECT id, turn_id, source, source_key FROM withheld_records
		 WHERE withheld_at BETWEEN ? AND ?
		 AND conversation_id IN (SELECT id FROM conversations)
		 AND (turn_id IS NULL OR turn_id IN (SELECT turn_id FROM turns))
		 ORDER BY id`,
		first,
		appliedAt,
	)) {
		const [{ record, conversation_id: conversationId }] = storage.exec<{
			record: string;
			conversation_id: string;
		}>(
			"SELECT record, conversation_id FROM withheld_records WHERE id = ?",
			row.id,
		) as [{ record: string; conversation_id: string }];
		const { turn_id: turnId, source, source_key: key } = row;
		if (source === "compaction") {
			// A chat that was summarized again keeps its newer summary.
			if (storage.get<string>(key) !== WITHHELD_SUMMARY) continue;
			storage.put(key, record);
		} else if (source === "events" || source === "messages") {
			const body = source === "events" ? "body" : "message";
			const [saved] = storage.exec(
				`UPDATE ${source} SET ${body} = ? WHERE seq = ? RETURNING seq`,
				record,
				Number(key),
			);
			if (!saved) {
				// A row that was taken out takes its time from the nearest one left.
				const [near] = storage.exec<{ at: string }>(
					`SELECT at FROM ${source} WHERE turn_id = ? ORDER BY abs(seq - ?) LIMIT 1`,
					turnId,
					Number(key),
				);
				if (!near) continue;
				if (source === "events")
					storage.run(
						"INSERT INTO events (seq, conversation_id, turn_id, at, type, body) VALUES (?, ?, ?, ?, ?, ?)",
						Number(key),
						conversationId,
						turnId,
						near.at,
						(JSON.parse(record) as Json).type,
						record,
					);
				else
					storage.run(
						"INSERT INTO messages (seq, conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?, ?)",
						Number(key),
						conversationId,
						turnId,
						near.at,
						record,
					);
			}
		} else if (source === "turns")
			storage.run(
				"UPDATE turns SET text = ? WHERE turn_id = ?",
				record,
				turnId,
			);
		else
			storage.run(
				"UPDATE binding_calls SET result = ? WHERE turn_id = ? AND call_key = ?",
				record,
				turnId,
				key,
			);
		storage.run("DELETE FROM withheld_records WHERE id = ?", row.id);
		if (turnId) restored.add(turnId);
	}
	return restored;
}

/**
 * Run once per store, inside the schema upgrade's transaction. A store that
 * already withheld the first list looks only for the reads added since: its
 * newer `usage.limits` answers hold a link, not figures.
 */
export function withholdStoredBillingFigures(
	storage: WorkspaceStorage,
	fromVersion: number,
	appliedAt: string | null,
): void {
	if (fromVersion > SINGLE_LINE_VERSION) return;
	const restored =
		fromVersion === RECEIPT_WORDS_VERSION && appliedAt
			? restoreReceiptTurns(storage, appliedAt)
			: new Set<string>();
	const seeded = new Map<string, Set<string>>();
	const seed = (conversationId: string, turnId: string) =>
		seeded.set(
			conversationId,
			(seeded.get(conversationId) ?? new Set()).add(turnId),
		);
	const reads =
		fromVersion < FIRST_WITHHELD_VERSION
			? BILLING_READS
			: fromVersion < 12
				? WIDER_SCOPE_FIGURE_TOOLS
				: [];
	if (reads.length)
		for (const [conversationId, turns] of seededTurns(storage, reads))
			for (const turnId of turns) seed(conversationId, turnId);
	// Version 13 may have been the first upgrade to see a listed read too.
	if (restored.size)
		for (const [conversationId, turns] of seededTurns(storage, BILLING_READS))
			for (const turnId of turns)
				if (restored.has(turnId)) seed(conversationId, turnId);
	for (const [conversationId, turns] of seededTurns(storage, WORK_HINTS))
		for (const turnId of turns)
			if (
				!seeded.get(conversationId)?.has(turnId) &&
				savesWorkFigures(storage, turnId)
			)
				seed(conversationId, turnId);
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

	/** What a turn's answers said, as readers and the model saw it. */
	function saidIn(turnId: string, text: string | null) {
		const said = events(turnId).map(({ body }) => {
			const event = JSON.parse(body) as Json;
			if (event.type === "assistant.delta") return String(event.text ?? "");
			if (event.type === "step.finished" || event.type === "view.shown")
				return ` ${JSON.stringify([event.result, event.summary, event.detail, event.toolResult])} `;
			return "";
		});
		return `${text ?? ""} ${said.join("")}`;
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

	/** A chat is named after its first reply, so its name can quote a figure. */
	function withholdTitle(conversationId: string, exact: Set<string>) {
		const [first] = storage.exec<{ body: string }>(
			"SELECT body FROM events WHERE conversation_id = ? AND type = 'turn.started' ORDER BY seq LIMIT 1",
			conversationId,
		);
		const asked = first && (JSON.parse(first.body) as Json).text;
		// The person's own words stay as they wrote them.
		const own =
			firstMessageTitle(typeof asked === "string" ? asked : "") || "Chat";
		const quotes = (title: unknown) =>
			typeof title === "string" &&
			title !== own &&
			(SAID_FIGURE.test(title) ||
				(title.match(EXACT_NUMBER) ?? []).some((number) => exact.has(number)));
		for (const row of storage.exec<EventRow>(
			"SELECT seq, type, body FROM events WHERE conversation_id = ? AND type = 'conversation.updated'",
			conversationId,
		)) {
			const body = JSON.parse(row.body) as Json;
			if (!quotes(body.title)) continue;
			keep(conversationId, null, "events", row.seq, row.body);
			storage.run(
				"UPDATE events SET body = ? WHERE seq = ?",
				JSON.stringify({ ...body, title: own }),
				row.seq,
			);
		}
		const [chat] = storage.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			conversationId,
		);
		if (!quotes(chat?.title)) return;
		keep(conversationId, null, "title", conversationId, chat!.title!);
		storage.run(
			"UPDATE conversations SET title = ? WHERE id = ?",
			own,
			conversationId,
		);
	}

	// Reports and notices the chat got about Work: their words stay, without
	// the figures. A reply to such a report can repeat them.
	for (const row of storage.exec<{
		seq: number;
		conversation_id: string;
		turn_id: string | null;
	}>(
		`SELECT seq, conversation_id, turn_id FROM events
		 WHERE type IN ('agent_run.ended', 'agent_run.question', 'work.card')
		 OR (type = 'reminder.posted' AND json_extract(body, '$.workItemId') IS NOT NULL)
		 OR (type = 'turn.started' AND json_extract(body, '$.runReport') IS NOT NULL)`,
	)) {
		const [{ body: saved, type }] = storage.exec<{
			body: string;
			type: string;
		}>("SELECT body, type FROM events WHERE seq = ?", row.seq) as [
			{ body: string; type: string },
		];
		const body = JSON.parse(saved) as Json;
		const next = withoutWorkFigures(body);
		if (next === body) continue;
		keep(row.conversation_id, row.turn_id, "events", row.seq, saved);
		storage.run(
			"UPDATE events SET body = ? WHERE seq = ?",
			JSON.stringify(next),
			row.seq,
		);
		if (type !== "turn.started" || !row.turn_id) continue;
		seed(row.conversation_id, row.turn_id);
		for (const { seq, message } of storage.exec<{
			seq: number;
			message: string;
		}>(
			"SELECT seq, message FROM messages WHERE turn_id = ? AND json_extract(message, '$.role') = 'user'",
			row.turn_id,
		)) {
			const asked = JSON.parse(message) as Json;
			const shown = withoutWorkFigures(asked);
			if (shown === asked) continue;
			keep(row.conversation_id, row.turn_id, "messages", seq, message);
			storage.run(
				"UPDATE messages SET message = ? WHERE seq = ?",
				JSON.stringify(shown),
				seq,
			);
		}
	}

	for (const [conversationId, seeds] of seeded) {
		let read = false;
		const exact = new Set<string>();
		for (const turn of storage.exec<{ turn_id: string; text: string | null }>(
			"SELECT turn_id, text FROM turns WHERE conversation_id = ? ORDER BY started_at, rowid",
			conversationId,
		)) {
			const seeded = seeds.delete(turn.turn_id);
			read ||= seeded;
			if (!read) continue;
			const said = saidIn(turn.turn_id, turn.text);
			const numbers = said.match(EXACT_NUMBER) ?? [];
			// A later answer in the chat may repeat what the model had read.
			if (
				!seeded &&
				!SAID_FIGURE.test(said) &&
				!numbers.some((number) => exact.has(number))
			)
				continue;
			for (const number of numbers) exact.add(number);
			withhold(conversationId, turn.turn_id);
		}
		for (const turnId of seeds) withhold(conversationId, turnId);

		const key = `compaction:${conversationId}`;
		const summary = storage.get<string>(key);
		if (summary !== undefined && summary !== WITHHELD_SUMMARY) {
			keep(conversationId, null, "compaction", key, summary);
			storage.put(key, WITHHELD_SUMMARY);
		}
		withholdTitle(conversationId, exact);
	}

	// Earlier versions withheld a chat's answers but not its name.
	for (const { id } of storage.exec<{ id: string }>(
		"SELECT id FROM conversations WHERE id IN (SELECT conversation_id FROM withheld_records)",
	))
		if (!seeded.has(id)) withholdTitle(id, new Set());
}
