/**
 * Append-only event ledger in the workspace's own SQLite. Every frame the UI
 * sees lands here first, so a subscriber that connects late or reconnects
 * replays from any sequence number, per conversation or object-wide.
 */
import type { OsWorkspaceEventKind } from "@tedix/db/queries/os-workspace-events";
import type { WorkspaceStorage } from "./runtime";
import type { UsageTotals, WireEvent, WireEventBody } from "./wire-events";

const CHANGE_HINT = "workspace.change_hint";
const CHANGE_HINT_STREAM = "@workspace-change-hints";
export const CHANGE_HINT_PILOT_LIMIT = 50;

export interface WorkspaceChangeHint {
	cursor: number;
	kind: OsWorkspaceEventKind;
}

export const EVENT_LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	conversation_id TEXT NOT NULL,
	turn_id TEXT,
	at TEXT NOT NULL,
	type TEXT NOT NULL,
	body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_conversation ON events(conversation_id, seq);
CREATE INDEX IF NOT EXISTS events_turn_at ON events(turn_id, at);
CREATE INDEX IF NOT EXISTS events_reply_usage ON events(conversation_id) WHERE type = 'assistant.done';
CREATE INDEX IF NOT EXISTS events_removed_usage ON events(conversation_id) WHERE type = 'usage.removed';
`;

/** Retain this many events; older rows are trimmed when the object is idle. */
export const EVENT_RETENTION = 100_000;

/**
 * The most event-body characters one replay or history page carries. A write
 * step keeps the whole written file in its event, so a busy chat reaches tens
 * of megabytes; loading that in one read exceeds the object's memory.
 */
export const EVENT_PAGE_CHARS = 4_000_000;

export interface EventPage {
	events: WireEvent[];
	/** Events remain beyond this page, in the direction it was read. */
	more: boolean;
}

interface EventRow {
	seq: number;
	conversation_id: string;
	turn_id: string | null;
	at: string;
	type: string;
	body: string;
}

function rowToEvent(row: EventRow): WireEvent {
	const body = JSON.parse(row.body) as WireEventBody;
	return {
		seq: row.seq,
		at: row.at,
		conversationId: row.conversation_id,
		...(row.turn_id ? { turnId: row.turn_id } : {}),
		...body,
	} as WireEvent;
}

export class SqlEventLedger {
	constructor(
		private readonly storage: WorkspaceStorage,
		private readonly push: (event: WireEvent) => void,
		private readonly now: () => Date = () => new Date(),
	) {
		storage.run(EVENT_LEDGER_SCHEMA);
	}

	append(
		conversationId: string,
		body: WireEventBody,
		{ broadcast = true, at = this.now().toISOString() } = {},
	): WireEvent {
		const turnId = "turnId" in body ? body.turnId : null;
		const [row] = this.storage.exec<EventRow>(
			"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, ?, ?, ?) RETURNING *",
			conversationId,
			turnId,
			at,
			body.type,
			JSON.stringify(body),
		);
		if (!row) throw new Error("event insert returned no row");
		const event = rowToEvent(row);
		if (broadcast) this.push(event);
		return event;
	}

	changeHints(after = 0): WorkspaceChangeHint[] {
		return this.storage
			.exec<{ body: string }>(
				"SELECT body FROM events WHERE conversation_id = ? AND type = ? ORDER BY seq ASC",
				CHANGE_HINT_STREAM,
				CHANGE_HINT,
			)
			.map((row) => JSON.parse(row.body) as WorkspaceChangeHint)
			.filter((hint) => hint.cursor > after);
	}

	/** Called in a storage transaction. The source head fences stale replays. */
	replayChangeHints(expectedHead: number, hints: WorkspaceChangeHint[]): void {
		const history = this.changeHints();
		let head = history.at(-1)?.cursor ?? 0;
		if (head !== expectedHead) throw new Error("Workspace event head changed");
		if (history.length + hints.length > CHANGE_HINT_PILOT_LIMIT)
			throw new Error("Workspace event pilot exceeds its row limit");
		for (const hint of hints) {
			if (!Number.isSafeInteger(hint.cursor) || hint.cursor <= head)
				throw new Error("Workspace event cursors are out of order");
			head = hint.cursor;
		}
		for (const hint of hints) {
			this.storage.run(
				"INSERT INTO events (conversation_id, at, type, body) VALUES (?, ?, ?, ?)",
				CHANGE_HINT_STREAM,
				this.now().toISOString(),
				CHANGE_HINT,
				JSON.stringify(hint),
			);
		}
	}

	/**
	 * Events after `afterSeq`, oldest first; one conversation or all. Stops at
	 * `EVENT_PAGE_CHARS`, so a caller that needs the rest asks again from the
	 * last seq it received.
	 */
	replay(
		afterSeq: number,
		conversationId: string | null,
		limit = 1_000,
	): WireEvent[] {
		return this.replayPage(afterSeq, conversationId, limit).events;
	}

	/** One bounded step of a replay; `more` says events remain after it. */
	replayPage(
		afterSeq: number,
		conversationId: string | null,
		limit = 1_000,
		maxChars = EVENT_PAGE_CHARS,
	): EventPage {
		return this.#page("after", afterSeq, conversationId, limit, maxChars);
	}

	/** The newest events before `beforeSeq` (history paging), oldest first. */
	history(
		conversationId: string,
		beforeSeq: number | null,
		limit = 500,
	): WireEvent[] {
		return this.historyPage(conversationId, beforeSeq, limit).events;
	}

	/** One bounded history page; `more` says older events remain before it. */
	historyPage(
		conversationId: string,
		beforeSeq: number | null,
		limit = 500,
		maxChars = EVENT_PAGE_CHARS,
	): EventPage {
		return this.#page(
			"before",
			beforeSeq ?? Number.MAX_SAFE_INTEGER,
			conversationId,
			limit,
			maxChars,
		);
	}

	/**
	 * Sizes are read first, so only the bodies that fit are loaded. A single
	 * event larger than the budget is still returned, alone.
	 */
	#page(
		direction: "after" | "before",
		seq: number,
		conversationId: string | null,
		limit: number,
		maxChars: number,
	): EventPage {
		const bounded = Math.min(Math.max(limit, 1), 5_000);
		const scope = conversationId ? "conversation_id = ? AND " : "";
		const scopeParams = conversationId ? [conversationId] : [];
		const sizes = this.storage.exec<{ seq: number; size: number }>(
			direction === "after"
				? `SELECT seq, LENGTH(body) AS size FROM events WHERE ${scope}type NOT IN (?, 'usage.removed') AND seq > ? ORDER BY seq ASC LIMIT ?`
				: `SELECT seq, LENGTH(body) AS size FROM events WHERE ${scope}type NOT IN (?, 'usage.removed') AND seq < ? ORDER BY seq DESC LIMIT ?`,
			...scopeParams,
			CHANGE_HINT,
			seq,
			bounded + 1,
		);
		let taken = 0;
		let chars = 0;
		for (const row of sizes) {
			if (taken === bounded || (taken > 0 && chars + row.size > maxChars))
				break;
			chars += row.size;
			taken += 1;
		}
		const edge = sizes[taken - 1]?.seq;
		if (edge === undefined) return { events: [], more: false };
		const rows = this.storage.exec<EventRow>(
			`SELECT * FROM events WHERE ${scope}type NOT IN (?, 'usage.removed') AND seq >= ? AND seq <= ? ORDER BY seq ASC`,
			...scopeParams,
			CHANGE_HINT,
			direction === "after" ? seq + 1 : edge,
			direction === "after" ? edge : seq - 1,
		);
		return { events: rows.map(rowToEvent), more: taken < sizes.length };
	}

	/** One turn's events of one type, oldest first. */
	ofTurn(turnId: string, type: WireEventBody["type"]): WireEvent[] {
		return this.storage
			.exec<EventRow>(
				"SELECT * FROM events WHERE turn_id = ? AND type = ? ORDER BY seq ASC",
				turnId,
				type,
			)
			.map(rowToEvent);
	}

	/** Requests a chat, or one of its replies, left in Tedix's approvals. */
	tediApprovalIds(conversationId: string, turnId?: string): string[] {
		return this.storage
			.exec<{ id: string }>(
				`SELECT DISTINCT json_extract(body, '$.approvalId') AS id FROM events
				 WHERE conversation_id = ? AND type = 'tedi_approval.requested'
					AND (? IS NULL OR turn_id = ?)`,
				conversationId,
				turnId ?? null,
				turnId ?? null,
			)
			.map((row) => row.id);
	}

	/** The first message of a conversation still in the ledger. */
	firstTurnText(conversationId: string): string | undefined {
		const [row] = this.storage.exec<{ text: string | null }>(
			`SELECT json_extract(body, '$.text') AS text FROM events
			 WHERE conversation_id = ? AND type = 'turn.started' ORDER BY seq LIMIT 1`,
			conversationId,
		);
		return row?.text ?? undefined;
	}

	/** The last notice a follow of this Work Item posted in a conversation. */
	lastFollowNotice(
		conversationId: string,
		workItemId: string,
	): Extract<WireEvent, { type: "reminder.posted" }> | undefined {
		const [row] = this.storage.exec<EventRow>(
			`SELECT * FROM events WHERE conversation_id = ? AND type = 'reminder.posted'
			 AND turn_id LIKE 'work-follow:%' AND json_extract(body, '$.workItemId') = ?
			 ORDER BY seq DESC LIMIT 1`,
			conversationId,
			workItemId,
		);
		const event = row && rowToEvent(row);
		return event?.type === "reminder.posted" ? event : undefined;
	}

	hasChatFile(conversationId: string, resourceId: string): boolean {
		return this.chatFileSequence(conversationId, resourceId) !== undefined;
	}

	chatFileSequence(
		conversationId: string,
		resourceId: string,
	): number | undefined {
		return this.chatFile(conversationId, resourceId)?.seq;
	}

	/** Where a file uploaded to this chat was first sent, and its name. */
	chatFile(
		conversationId: string,
		resourceId: string,
	): { seq: number; title: string | null } | undefined {
		return this.storage.exec<{ seq: number; title: string | null }>(
			`SELECT events.seq, json_extract(file.value, '$.title') AS title FROM events, json_each(events.body, '$.attachments') AS file
			 WHERE events.conversation_id = ? AND events.type IN ('turn.started', 'message.queued', 'message.read', 'message.returned')
			   AND json_extract(file.value, '$.chatOnly') = 1
			   AND json_extract(file.value, '$.outputId') = ?
			 ORDER BY events.seq
			 LIMIT 1`,
			conversationId,
			resourceId,
		)[0];
	}

	latestSeq(): number {
		const [row] = this.storage.exec<{ seq: number | null }>(
			"SELECT MAX(seq) AS seq FROM events WHERE type != ?",
			CHANGE_HINT,
		);
		return row?.seq ?? 0;
	}

	/**
	 * Usage of every finished reply still in the ledger, per conversation.
	 * Replies older than `EVENT_RETENTION` events are no longer counted.
	 */
	usageByConversation(): Map<string, UsageTotals> {
		const rows = this.storage.exec<{
			conversation_id: string;
			input_tokens: number;
			output_tokens: number;
			cost_usd: number | null;
			unpriced: number;
		}>(
			`SELECT conversation_id,
				SUM(input) AS input_tokens,
				SUM(output) AS output_tokens,
				SUM(cost) AS cost_usd,
				SUM(cost IS NULL) AS unpriced
			FROM (
				SELECT conversation_id,
					coalesce(json_extract(body, '$.usage.inputTokens'), 0) AS input,
					coalesce(json_extract(body, '$.usage.outputTokens'), 0) AS output,
					json_extract(body, '$.usage.costUsd') AS cost
				FROM events
				WHERE type = 'assistant.done' AND json_type(body, '$.usage') = 'object'
				UNION ALL
				SELECT conversation_id,
					coalesce(json_extract(body, '$.usage.inputTokens'), 0),
					coalesce(json_extract(body, '$.usage.outputTokens'), 0),
					json_extract(body, '$.usage.costUsd')
				FROM events
				WHERE type = 'usage.removed'
			)
			GROUP BY conversation_id`,
		);
		return new Map(
			rows.map((row) => [
				row.conversation_id,
				{
					inputTokens: row.input_tokens,
					outputTokens: row.output_tokens,
					...(row.cost_usd === null ? {} : { costUsd: row.cost_usd }),
					...(row.unpriced > 0 ? { unpricedReplies: row.unpriced } : {}),
				},
			]),
		);
	}

	trim(): void {
		this.storage.run(
			"DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events WHERE type != ?) - ? AND type != ?",
			CHANGE_HINT,
			EVENT_RETENTION,
			CHANGE_HINT,
		);
	}
}

/** The most characters of a write payload an event keeps inline. */
export const EVENT_INPUT_CHARS = 2_000;

/**
 * A write payload for an event. The full arguments live in the approvals
 * table, so a large payload is replaced by its size and top-level keys
 * instead of being stored again in every event that mentions it.
 */
export function boundedEventInput(
	input: unknown,
	max = EVENT_INPUT_CHARS,
): unknown {
	if (input === undefined) return undefined;
	const text = JSON.stringify(input) ?? "";
	if (text.length <= max) return input;
	return {
		truncated: true,
		chars: text.length,
		...(input && typeof input === "object" && !Array.isArray(input)
			? { keys: Object.keys(input).slice(0, 20) }
			: {}),
	};
}

/** The most characters of a step's code or result an event keeps. */
export const EVENT_TEXT_CHARS = 4_000;

/** Code or a result for an event: the start of it, and how much was left out. */
export function boundedEventText(text: string, max = EVENT_TEXT_CHARS): string {
	return text.length <= max
		? text
		: `${text.slice(0, max)}\n… ${text.length - max} more characters not shown`;
}

/** Adds conversation totals together; `undefined` when there is nothing to add. */
export function sumUsageTotals(
	totals: Iterable<UsageTotals>,
): UsageTotals | undefined {
	let sum: UsageTotals | undefined;
	for (const item of totals) {
		const costUsd =
			item.costUsd === undefined
				? sum?.costUsd
				: (sum?.costUsd ?? 0) + item.costUsd;
		const unpricedReplies =
			(sum?.unpricedReplies ?? 0) + (item.unpricedReplies ?? 0);
		sum = {
			inputTokens: (sum?.inputTokens ?? 0) + item.inputTokens,
			outputTokens: (sum?.outputTokens ?? 0) + item.outputTokens,
			...(costUsd === undefined ? {} : { costUsd }),
			...(unpricedReplies > 0 ? { unpricedReplies } : {}),
		};
	}
	return sum;
}
