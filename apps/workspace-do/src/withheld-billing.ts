import {
	BILLING_FIGURE_TOOLS,
	WIDER_SCOPE_FIGURE_TOOLS,
} from "@tedix/api-contract/utils/billing-figure-tools";
import {
	BILLING_FIGURE as FIGURE,
	ROUTING_RECEIPT_MARKERS,
	WITHHELD_ANSWER,
} from "@tedix/api-contract/utils/withheld-billing";
import {
	billingEvidence,
	hasOwner,
	isCustomers,
	isOwnedLabel,
	namesNothingElse,
	namesOtherSubject,
} from "@tedix/api-contract/utils/billing-evidence";
import {
	holdsPlanShare,
	holdsSplitReading,
	namesPlanReading,
	unclearFigures,
	withoutWorkFigures,
} from "@tedix/api-contract/utils/work-billing-notes";
import { conversationParticipants, queuePersonChats } from "./person-chats";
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
 * Earlier versions decided by words that anything can hold: a receipt, a line
 * with "balance", any share in a chat's name. From this version on an answer is
 * judged as it was first saved, also when it is withheld, and before any row
 * moves. A withheld answer comes back only when nothing in it leaves a doubt.
 * Version 16 did this too, but took a chat's name for any equal number and
 * missed a route's forecast under its own heading.
 */
const JUDGED_AS_SAVED_VERSION = 17;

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

/** A name that was taken out and came back. */
const RESTORED_TITLE = "restored_title";

/** Counts only: what the upgrades did to the names of the chats in a store. */
export function countWithheldTitles(storage: WorkspaceStorage) {
	const [counts] = storage.exec<{
		replaced: number;
		restored: number;
		kept: number;
	}>(
		`WITH chats AS (
			SELECT id, title,
				EXISTS (SELECT 1 FROM withheld_records WHERE conversation_id = conversations.id AND source = 'title') AS replaced,
				EXISTS (SELECT 1 FROM withheld_records WHERE conversation_id = conversations.id AND source = ?) AS restored
			FROM conversations
			WHERE id IN (SELECT conversation_id FROM withheld_records)
		)
		SELECT coalesce(sum(replaced), 0) AS replaced,
			coalesce(sum(restored), 0) AS restored,
			coalesce(sum(NOT replaced AND NOT restored AND (title GLOB '*[0-9]%*' OR title GLOB '*[0-9] %*')), 0) AS kept
		FROM chats`,
		RESTORED_TITLE,
	);
	return counts!;
}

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

interface SavedCall {
	call_key: string;
	tool: string;
	result: string | null;
}
/** One turn as it was first saved, whether or not it is withheld now. */
interface SavedTurn {
	/** When it was withheld, or null for a turn that readers see. */
	withheldAt: string | null;
	events: Json[];
	messages: Json[];
	text: string | null;
	calls: SavedCall[];
}

/** Rows a reader still sees changed, but whose answer is not withheld. */
const isNote = (source: string, record: string) => {
	if (source !== "events" && source !== "messages") return false;
	const row = JSON.parse(record) as Json;
	return source === "messages"
		? row.role === "user"
		: !/^(?:assistant|step|view|image|approval)\.|^work\.offer$/.test(
				String(row.type),
			);
};

/** The first original of each row; a second pass can only have kept a notice. */
function originalsOf(
	storage: WorkspaceStorage,
	conversationId: string,
	turnId: string | null,
) {
	const originals = new Map<string, Original>();
	for (const row of storage.exec<Original>(
		"SELECT id, source, source_key, record, withheld_at FROM withheld_records WHERE conversation_id = ? AND turn_id IS ? ORDER BY id",
		conversationId,
		turnId,
	)) {
		const key = `${row.source}:${row.source_key}`;
		if (!originals.has(key)) originals.set(key, row);
	}
	return originals;
}
interface Original {
	id: number;
	source: string;
	source_key: string;
	record: string;
	withheld_at: string;
}

function savedTurn(
	storage: WorkspaceStorage,
	conversationId: string,
	turnId: string,
	originals: ReadonlyMap<string, Original>,
): SavedTurn {
	const rows = (source: "events" | "messages", column: string) => {
		const saved = new Map(
			storage
				.exec<{ seq: number; body: string }>(
					`SELECT seq, ${column} AS body FROM ${source} WHERE turn_id = ? AND conversation_id = ?`,
					turnId,
					conversationId,
				)
				.map((row) => [row.seq, row.body]),
		);
		for (const row of originals.values())
			if (row.source === source) saved.set(Number(row.source_key), row.record);
		return [...saved]
			.sort(([one], [other]) => one - other)
			.map(([, body]) => JSON.parse(body) as Json);
	};
	const [turn] = storage.exec<{ text: string | null }>(
		"SELECT text FROM turns WHERE turn_id = ?",
		turnId,
	);
	return {
		withheldAt:
			[...originals.values()].find(
				({ source, record }) => !isNote(source, record),
			)?.withheld_at ?? null,
		events: rows("events", "body"),
		messages: rows("messages", "message"),
		text: originals.get(`turns:${turnId}`)?.record ?? turn?.text ?? null,
		calls: storage
			.exec<SavedCall>(
				"SELECT call_key, tool, result FROM binding_calls WHERE turn_id = ?",
				turnId,
			)
			.map((call) => ({
				...call,
				result:
					originals.get(`binding_calls:${call.call_key}`)?.record ??
					call.result,
			})),
	};
}

/** Whether a turn asked for a listed read, by its name or in its code. */
const namesBillingRead = ({ events, messages, calls }: SavedTurn) => {
	const said = JSON.stringify([
		events.filter(({ type }) => /^step\./.test(String(type))),
		messages.filter(({ role }) => role !== "user"),
		calls,
	]);
	return BILLING_READS.some((read) => said.includes(read));
};

/** The words of a turn's replies, each whole. */
function repliesOf({ events, messages, text }: SavedTurn): string[] {
	const replies = text ? [text] : [];
	replies.push(
		events
			.filter(({ type }) => type === "assistant.delta")
			.map((event) => String(event.text ?? ""))
			.join(""),
	);
	for (const { role, content } of messages)
		if (role === "assistant")
			for (const part of Array.isArray(content) ? content : [content])
				if (typeof part === "string") replies.push(part);
				else if (typeof part?.text === "string") replies.push(part.text);
	return replies;
}

/** What a turn's tools returned and drew, as readers and the model saw it. */
const resultsOf = ({ events, messages, calls }: SavedTurn): unknown[] => [
	...events.map((event) => [
		event.result,
		event.summary,
		event.detail,
		event.error,
		event.toolResult,
	]),
	...messages.flatMap(({ role, content }) =>
		role === "user" || role === "assistant" ? [] : [content],
	),
	...calls.map(({ result }) => result),
];

/**
 * Whether a turn saved a Work answer that quotes a figure. A Work call's own
 * saved result decides. A script's result can mix in a customer's costs, so it
 * counts only when no whole Work result was kept.
 */
function savesWorkFigures(turn: SavedTurn): boolean {
	const journaled = new Set<string>();
	const read: string[] = [];
	for (const { call_key: key, tool, result } of turn.calls) {
		if (result === null) continue;
		if (!WORK_TOOL.test(tool) && !WORK_RESULT.test(result)) continue;
		if (holdsWorkFigure(result)) return true;
		read.push(...textsIn(result));
		journaled.add(key);
	}

	const tools = new Map<unknown, string>();
	const mixed: unknown[] = [];
	let answers = journaled.size;
	let missing = false;
	let readsWork = answers > 0;
	for (const event of turn.events) {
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
		if (event.type !== "step.finished") continue;
		const tool = tools.get(event.stepId) ?? String(event.tool ?? "");
		const saved = [event.result, event.summary, event.detail, event.error];
		if (tool.startsWith("run_code")) mixed.push(saved);
		else if (
			WORK_TOOL.test(tool) ||
			saved.some((text) => typeof text === "string" && WORK_RESULT.test(text))
		) {
			if (saved.some(holdsWorkFigure)) return true;
			read.push(...textsIn(saved));
			answers++;
			missing ||=
				!journaled.has(String(event.stepId)) &&
				(event.status === "unknown" || CUT_RESULT.test(String(event.result)));
		}
	}
	const replies = repliesOf(turn);
	mixed.push(...replies);
	for (const message of turn.messages) {
		if (message.role === "user") continue;
		mixed.push(message.content);
		if (!answers || missing) {
			const text = JSON.stringify(message);
			readsWork ||= WORK_IN_CODE.test(text) || WORK_RESULT.test(text);
		}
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

/** Everything a turn said or read, as separate texts. */
const saidIn = (turn: SavedTurn) => [
	...repliesOf(turn),
	...textsIn(resultsOf(turn)),
];

/**
 * Whether a withheld turn that no rule explains any more still leaves a doubt:
 * it names a plan reading somewhere and holds a figure that does not say what
 * else it measures.
 */
function leavesDoubt(turn: SavedTurn): boolean {
	const said = saidIn(turn);
	const asked = turn.events.map((event) =>
		event.type === "turn.started" ? String(event.text ?? "") : "",
	);
	return (
		[...said, ...asked].some(namesPlanReading) &&
		said.some((text) => unclearFigures(text, true).length > 0)
	);
}

/** A figure in a JSON field, whose name holds the unit. */
const FIELD_FIGURE =
	/\w*(?:percent|usd|eur|credit|cents|amount|spen[dt]|cost|balance|allowance|used|left|remaining)\w*[\\"']+\s?:\s?[\\"']*(-?\d[\d.]*)/gi;
const valueOf = (figure: string) =>
	Number(
		/\d[\d.,]*/
			.exec(figure)?.[0]
			.replace(/[.,]+$/, "")
			.replace(",", "."),
	);

/** The figures a chat lost, to tell whether other words quote one of them. */
class WithheldFigures {
	readonly #exact = new Set<string>();
	readonly #values = new Set<number>();

	/** `listed`: the turn asked for a listed read, so all it returned counts. */
	add(turn: SavedTurn, listed: boolean) {
		const results = resultsOf(turn);
		const returned = JSON.stringify(results);
		const shown = listed ? "" : JSON.stringify(withoutWorkFigures(results));
		const numbers = (text: string) => [
			...(text.match(EXACT_NUMBER) ?? []),
			...[...text.matchAll(FIELD_FIGURE)].map(([, value]) => value!),
		];
		const kept = new Set(numbers(shown));
		for (const number of [
			...numbers(returned).filter((value) => !kept.has(value)),
			...numbers(JSON.stringify(repliesOf(turn))),
		]) {
			if (number.match(EXACT_NUMBER)?.[0] === number) this.#exact.add(number);
			this.#values.add(valueOf(number));
		}
		// A run report is the message its turn answers.
		const reports = turn.events.flatMap((event) =>
			event.runReport ? [String(event.text ?? "")] : [],
		);
		for (const said of reports.flatMap(
			(text) => text.match(EXACT_NUMBER) ?? [],
		))
			this.#exact.add(said);
		for (const text of [...saidIn(turn), ...reports])
			for (const figure of unclearFigures(text))
				this.#values.add(valueOf(figure));
	}

	/** Whether a text repeats one of the exact numbers. */
	repeatedIn = (text: string) =>
		(text.match(EXACT_NUMBER) ?? []).some((said) => this.#exact.has(said));

	/**
	 * Whether a chat's name quotes one, also rounded or as what is left. The
	 * same number alone is no quote: "QA rollout 40%" is about the rollout,
	 * whatever the chat read before.
	 */
	quotedIn(title: string): boolean {
		const billing =
			billingEvidence(title, "share") === 2 ||
			withoutWorkFigures(title) !== title;
		if (
			!billing &&
			(namesOtherSubject(title) || isOwnedLabel(title) || isCustomers(title))
		)
			return false;
		const clear = billing || namesNothingElse(title);
		// "Codex pilot 27.31%" repeats the reading; "Team offsite 27.31%" does not.
		if (this.repeatedIn(title))
			return clear || hasOwner(title) || !/\d\s?(?:%|percent\b)/i.test(title);
		return (
			clear &&
			unclearFigures(title, true).some((figure) => {
				const said = valueOf(figure);
				return [...this.#values].some(
					(value) =>
						said === value ||
						said === Math.round(value) ||
						(/%|percent/i.test(figure) && said === Math.round(100 - value)),
				);
			})
		);
	}
}

/** Puts one withheld row back as it was saved. */
function putBack(
	storage: WorkspaceStorage,
	conversationId: string,
	turnId: string | null,
	{ source, source_key: key, record }: Original,
): void {
	if (source === "events" || source === "messages") {
		const column = source === "events" ? "body" : "message";
		const [saved] = storage.exec(
			`UPDATE ${source} SET ${column} = ? WHERE seq = ? RETURNING seq`,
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
			if (!near) return;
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
		storage.run("UPDATE turns SET text = ? WHERE turn_id = ?", record, turnId);
	else if (source === "binding_calls")
		storage.run(
			"UPDATE binding_calls SET result = ? WHERE turn_id = ? AND call_key = ?",
			record,
			turnId,
			key,
		);
	else if (source === "title") {
		storage.run(
			"UPDATE conversations SET title = ? WHERE id = ?",
			record,
			conversationId,
		);
		// The row stays, so that names put back can be counted.
		storage.run(
			"UPDATE withheld_records SET source = ? WHERE conversation_id = ? AND source = 'title'",
			RESTORED_TITLE,
			conversationId,
		);
		return;
	} else storage.put(key, record);
	storage.run(
		"DELETE FROM withheld_records WHERE conversation_id = ? AND turn_id IS ? AND source = ? AND source_key = ?",
		conversationId,
		turnId,
		source,
		key,
	);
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
	if (fromVersion >= JUDGED_AS_SAVED_VERSION) return;
	const reads =
		fromVersion < FIRST_WITHHELD_VERSION
			? BILLING_READS
			: fromVersion < 12
				? WIDER_SCOPE_FIGURE_TOOLS
				: [];
	/** Turns that hold a figure for a reason their own answers do not show. */
	const seeded: Map<string, Set<string>> = reads.length
		? seededTurns(storage, reads)
		: new Map();
	const seed = (conversationId: string, turnId: string) =>
		seeded.set(
			conversationId,
			(seeded.get(conversationId) ?? new Set()).add(turnId),
		);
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

	/**
	 * A chat is named after its first reply, or by a person. Its name goes only
	 * when it quotes a figure the chat lost, and a name that an earlier version
	 * took without that comes back.
	 */
	function judgeTitle(conversationId: string, figures: WithheldFigures) {
		const [first] = storage.exec<{ body: string }>(
			"SELECT body FROM events WHERE conversation_id = ? AND type = 'turn.started' ORDER BY seq LIMIT 1",
			conversationId,
		);
		const asked = first && (JSON.parse(first.body) as Json).text;
		// The person's own words stay as they wrote them.
		const own =
			firstMessageTitle(typeof asked === "string" ? asked : "") || "Chat";
		const quotes = (title: unknown) =>
			typeof title === "string" && title !== own && figures.quotedIn(title);
		const originals = originalsOf(storage, conversationId, null);
		let changed = false;
		for (const row of storage.exec<EventRow>(
			"SELECT seq, type, body FROM events WHERE conversation_id = ? AND type = 'conversation.updated'",
			conversationId,
		)) {
			const body = JSON.parse(row.body) as Json;
			const original = originals.get(`events:${row.seq}`);
			if (original) {
				if (!quotes((JSON.parse(original.record) as Json).title))
					putBack(storage, conversationId, null, original);
			} else if (quotes(body.title)) {
				keep(conversationId, null, "events", row.seq, row.body);
				storage.run(
					"UPDATE events SET body = ? WHERE seq = ?",
					JSON.stringify({ ...body, title: own }),
					row.seq,
				);
			}
		}
		const [chat] = storage.exec<{ title: string | null }>(
			"SELECT title FROM conversations WHERE id = ?",
			conversationId,
		);
		// The last one: a person can have renamed the chat between two upgrades.
		const [original] = storage.exec<Original>(
			"SELECT id, source, source_key, record, withheld_at FROM withheld_records WHERE conversation_id = ? AND source = 'title' ORDER BY id DESC LIMIT 1",
			conversationId,
		);
		// A name given since then stays.
		if (original && chat?.title === own && !quotes(original.record)) {
			putBack(storage, conversationId, null, original);
			changed = true;
		} else if (quotes(chat?.title)) {
			keep(conversationId, null, "title", conversationId, chat!.title!);
			storage.run(
				"UPDATE conversations SET title = ? WHERE id = ?",
				own,
				conversationId,
			);
			changed = true;
		}
		// Home keeps its own list of a person's chats.
		if (changed)
			queuePersonChats(
				storage,
				conversationParticipants(storage, conversationId),
			);
	}

	/**
	 * A report or notice as it may be read, from its first saved words. Returns
	 * whether those words quote a figure.
	 */
	function judgeNote(
		conversationId: string,
		turnId: string | null,
		source: "events" | "messages",
		seq: number,
		shown: string,
	): boolean {
		const original = originalsOf(storage, conversationId, turnId).get(
			`${source}:${seq}`,
		);
		const saved = JSON.parse(original?.record ?? shown) as Json;
		const next = withoutWorkFigures(saved);
		const texts = textsIn(next);
		if (
			original &&
			textsIn(saved).some(namesPlanReading) &&
			texts.some((text) => unclearFigures(text, true).length > 0)
		)
			return true;
		if (next === saved) {
			if (original) putBack(storage, conversationId, turnId, original);
			return false;
		}
		if (!original) keep(conversationId, turnId, source, seq, shown);
		storage.run(
			`UPDATE ${source} SET ${source === "events" ? "body" : "message"} = ? WHERE seq = ?`,
			JSON.stringify(next),
			seq,
		);
		return true;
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
		const [{ body, type }] = storage.exec<{ body: string; type: string }>(
			"SELECT body, type FROM events WHERE seq = ?",
			row.seq,
		) as [{ body: string; type: string }];
		const { conversation_id: conversationId, turn_id: turnId } = row;
		const quotes = judgeNote(conversationId, turnId, "events", row.seq, body);
		if (type !== "turn.started" || !turnId) continue;
		if (quotes) seed(conversationId, turnId);
		for (const { seq, message } of storage.exec<{
			seq: number;
			message: string;
		}>(
			"SELECT seq, message FROM messages WHERE turn_id = ? AND json_extract(message, '$.role') = 'user'",
			turnId,
		))
			judgeNote(conversationId, turnId, "messages", seq, message);
	}

	/** Turns to judge: those that read Work and those that are withheld. */
	const candidates = seededTurns(storage, WORK_HINTS);
	for (const { conversation_id, turn_id } of storage.exec<{
		conversation_id: string;
		turn_id: string | null;
	}>(
		`SELECT DISTINCT conversation_id, turn_id FROM withheld_records
		 WHERE conversation_id IN (SELECT id FROM conversations)`,
	)) {
		const turns = candidates.get(conversation_id) ?? new Set();
		candidates.set(conversation_id, turn_id ? turns.add(turn_id) : turns);
	}
	for (const [conversationId, turns] of seeded)
		candidates.set(
			conversationId,
			new Set([...(candidates.get(conversationId) ?? []), ...turns]),
		);

	for (const [conversationId, turns] of candidates) {
		const seeds = seeded.get(conversationId) ?? new Set();
		const figures = new WithheldFigures();
		/** Until when the model could still read a figure this chat holds. */
		let readUntil = "";
		let added = false;
		const judge = (turnId: string, startedAt: string) => {
			const candidate = turns.delete(turnId);
			// An answer from after that time cannot repeat a figure.
			const later = startedAt <= readUntil;
			if (!candidate && !later) return;
			const originals = originalsOf(storage, conversationId, turnId);
			const turn = savedTurn(storage, conversationId, turnId, originals);
			const listed =
				seeds.has(turnId) ||
				(turn.withheldAt !== null && namesBillingRead(turn));
			const holds =
				listed ||
				(candidate && savesWorkFigures(turn)) ||
				(later &&
					(figures.repeatedIn(
						JSON.stringify([repliesOf(turn), resultsOf(turn)]),
					) ||
						saidIn(turn).some((text) => unclearFigures(text).length > 0)));
			if (holds || (turn.withheldAt && leavesDoubt(turn))) {
				figures.add(turn, listed);
				const until = turn.withheldAt ?? now;
				if (until > readUntil) readUntil = until;
				if (turn.withheldAt) return;
				added = true;
				withhold(conversationId, turnId);
			} else if (turn.withheldAt)
				for (const row of originals.values())
					if (!isNote(row.source, row.record))
						putBack(storage, conversationId, turnId, row);
		};
		for (const { turn_id, started_at } of storage.exec<{
			turn_id: string;
			started_at: string;
		}>(
			"SELECT turn_id, started_at FROM turns WHERE conversation_id = ? ORDER BY started_at, rowid",
			conversationId,
		))
			judge(turn_id, started_at);
		for (const turnId of [...turns]) judge(turnId, now);

		const key = `compaction:${conversationId}`;
		const summary = storage.get<string>(key);
		if (added && summary !== undefined && summary !== WITHHELD_SUMMARY) {
			keep(conversationId, null, "compaction", key, summary);
			storage.put(key, WITHHELD_SUMMARY);
		} else if (!readUntil && summary === WITHHELD_SUMMARY) {
			// Every answer it summed up is back.
			const [original] = storage.exec<Original>(
				"SELECT id, source, source_key, record, withheld_at FROM withheld_records WHERE conversation_id = ? AND source = 'compaction' ORDER BY id DESC LIMIT 1",
				conversationId,
			);
			if (original && !holdsWorkFigure(original.record))
				putBack(storage, conversationId, null, original);
		}
		judgeTitle(conversationId, figures);
	}
}
