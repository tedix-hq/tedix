import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stringValue } from "./home-payload-string";

export interface HomeRunEvent {
	createdAt?: string;
	id?: string;
	kind?: string;
	/** Message this event belongs to, when the row carries one. */
	messageId?: string;
	offset: string;
	payload?: unknown;
	/**
	 * Row-local ordering key the kernel stamps on streamed frames (answer deltas,
	 * phase transitions). Present only on the kinds that need ordering; the
	 * array-index `offset` stays the resume cursor.
	 */
	sequence?: number;
}

export interface HomeRunEventsPage {
	events: HomeRunEvent[];
	/** Resume cursor for the next read: the last delivered event's offset. */
	nextOffset: string;
	/** Run terminal status when the server reports one. */
	status?: string;
	/**
	 * True when this page reached the tail of the stream — i.e. it came back
	 * empty. A FULL page never means caught up: the server bounds a page by
	 * `limit`, so later offsets can still hold events.
	 */
	upToDate: boolean;
	/**
	 * The run's terminal receipt, computed from the run row rather than from this
	 * page. It can be true while later offsets still hold events, so it is a
	 * "will not grow" signal, never "you have read everything".
	 */
	closed?: boolean;
	/** Id of the authoritative terminal event, when the receipt names one. */
	terminalEventId?: string;
	/** A status the server stated outright (as opposed to one derived from events). */
	explicitStatus?: string;
}

/**
 * Sentinel offset meaning "read from the beginning of the stream". The kernel
 * runtime event reader (`kernelRuntime/readRunEvents`) uses an array-index
 * offset model: `0` reads from the start, `nextOffset = start + delivered`.
 */
export const HOME_RUN_EVENTS_START = "0";

/**
 * Events per page. Sized well under the Code Mode gateway's result budget: a
 * whole Home run's stream does not fit in one gateway result, and a truncated
 * result carries no events at all.
 */
export const HOME_RUN_EVENTS_PAGE = 12;

function numericOffset(value: unknown, fallback: number): number {
	const parsed =
		typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value;
	if (
		typeof parsed !== "number" ||
		!Number.isSafeInteger(parsed) ||
		parsed < 0
	) {
		return fallback;
	}
	return parsed;
}

/**
 * Derive a settled run status from terminal event(s) so the follow loop can
 * stop and the CLI can label the outcome. The kernel reader signals termination
 * via `stream.closed` + `terminalEventId`; the matching event's `kind` carries
 * the failed/canceled/approval nuance.
 *
 * KEYSTONE: do NOT trust `events[events.length - 1]` as the terminal event.
 * The durable ledger's `submission.settled` event trails the authoritative
 * `run.failed` / `run.canceled` etc., so a failed/canceled run ending with a
 * trailing `submission.settled` would be mistaken for success. Instead:
 *
 * 1. If `terminalEventId` is provided and found, use that event's kind.
 * 2. Otherwise scan ALL events for any authoritative fail/cancel kind and
 *    return the worst-case non-success status found.
 * 3. Only fall through to "completed" when no fail/cancel signal is present.
 */
export function settledStatusFromTerminal(
	events: HomeRunEvent[],
	terminalEventId: string | undefined,
): string {
	// Try the authoritative terminal event first.
	if (terminalEventId) {
		const terminal = events.find((event) => event.id === terminalEventId);
		if (terminal) {
			const kind = terminal.kind ?? "";
			// `submission.settled` is a trailing ledger event and not an outcome.
			// Scan the whole page before defaulting it to success.
			if (!kind.startsWith("submission.")) {
				if (/fail|error/i.test(kind)) return "failed";
				if (/cancel/i.test(kind)) return "canceled";
				if (/approval|approve|await/i.test(kind)) return "requires_approval";
				return "completed";
			}
		}
	}
	// terminalEventId absent, not found, or only a trailing submission event — scan ALL events for authoritative
	// fail/cancel signals rather than trusting the last event (which may be a
	// trailing submission.settled that follows the real outcome).
	let sawApproval = false;
	for (const event of events) {
		const kind = event.kind ?? "";
		if (/fail|error/i.test(kind)) return "failed";
		if (/cancel/i.test(kind)) return "canceled";
		if (/approval|approve|await/i.test(kind)) sawApproval = true;
	}
	if (sawApproval) return "requires_approval";
	return "completed";
}

/**
 * Normalize a `read_home_run_events` payload into a Tedix event page. The
 * kernel runtime reader returns `{ events, stream: { offset, nextOffset, closed,
 * terminalEventId } }` with an array-index offset model: each event's resume
 * offset is `stream.offset + i`, `nextOffset` is the cursor to read next, and
 * `stream.closed` is the terminal signal. `status` stays undefined while the
 * run is live so the follow loop keeps polling, and resolves to a settled
 * status once the stream closes. Tolerant of a flatter root-level shape.
 */
export function parseHomeRunEventsPage(
	payload: unknown,
	previousOffset: string = HOME_RUN_EVENTS_START,
): HomeRunEventsPage {
	const root = isRecord(payload) ? payload : {};
	const stream = isRecord(root.stream) ? root.stream : root;
	const rawEvents = Array.isArray(root.events)
		? root.events
		: Array.isArray(stream.events)
			? stream.events
			: [];
	const start = numericOffset(stream.offset, numericOffset(previousOffset, 0));
	const events: HomeRunEvent[] = [];
	rawEvents.forEach((entry, index) => {
		if (!isRecord(entry)) return;
		const sequence =
			typeof entry.sequence === "number" && Number.isFinite(entry.sequence)
				? entry.sequence
				: undefined;
		const messageId = stringValue(entry.messageId);
		events.push({
			offset: String(start + index),
			kind: stringValue(entry.kind) ?? stringValue(entry.type),
			createdAt: stringValue(entry.createdAt) ?? stringValue(entry.at),
			id: stringValue(entry.id),
			...(messageId ? { messageId } : {}),
			...(sequence !== undefined ? { sequence } : {}),
			payload:
				"payload" in entry && entry.payload !== undefined
					? entry.payload
					: entry.delta,
		});
	});
	const nextOffset = String(
		numericOffset(stream.nextOffset, start + events.length),
	);
	const closed = stream.closed === true || root.closed === true;
	// A page is only "caught up" when it came back EMPTY. A full page means the
	// server hit this read's `limit`, and later offsets still hold events —
	// treating that as caught-up is what made the follow loop re-read offset 0
	// forever instead of draining the stream.
	const upToDate = events.length === 0;
	const terminalEventId = stringValue(stream.terminalEventId);
	const explicitStatus =
		stringValue(stream.status) ??
		stringValue(root.status) ??
		stringValue(isRecord(root.run) ? root.run.status : undefined);
	let status: string | undefined;
	if (closed) {
		if (explicitStatus) {
			status = explicitStatus;
		} else if (
			terminalEventId &&
			!events.some((e) => e.id === terminalEventId)
		) {
			// The terminal event is not in THIS page — either a split page or a
			// paginated read that has not reached it yet. Indeterminate, never an
			// implied success. `streamHomeRunEvents` resolves the paginated case
			// from the terminal signals it accumulates across pages.
			status = "unknown";
		} else {
			status = settledStatusFromTerminal(events, terminalEventId);
		}
	} else {
		status = explicitStatus;
	}
	return {
		events,
		nextOffset,
		status,
		upToDate,
		closed,
		...(terminalEventId ? { terminalEventId } : {}),
		...(explicitStatus ? { explicitStatus } : {}),
	};
}
