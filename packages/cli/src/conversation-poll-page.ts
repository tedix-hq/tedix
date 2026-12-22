import { HomeMessageSchema } from "@tedix/api-contract/schemas/kernel-conversations";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult } from "./code-result";

export interface PolledMessage {
	id: string;
	role: string;
	content: string;
	/** The homeRun/run id that produced this message (from message.runId). */
	runId?: string;
	/** ISO timestamp, used for secondary sort if needed. */
	createdAt?: string;
}

/**
 * Parse a `readHomeMessages` tool response into a flat array of PolledMessages.
 * Tolerant of the live envelope shape: `{ messages: [...] }` or `{ data: [...] }`
 * or a raw array at the root. Each element must have an `id` and a `role`.
 */
export function parseHomeMessagesPayload(payload: unknown): PolledMessage[] {
	const arr = extractMessageArray(payload);
	// Fast path: when the array validates against the contract, project the typed
	// HomeMessages (same shape the API serves + Tedix OS consumes). Otherwise fall back
	// to the tolerant per-field dig below — fail-open, never throws.
	const parsed = HomeMessageSchema.array().safeParse(arr);
	if (parsed.success) {
		return parsed.data.map((m) => ({
			id: m.id,
			role: m.role,
			content: m.content,
			...(m.runId ? { runId: m.runId } : {}),
			...(m.createdAt ? { createdAt: m.createdAt } : {}),
		}));
	}
	if (process.env.TEDIX_DEBUG && arr.length > 0) {
		console.error(
			"[parseHomeMessagesPayload] payload failed HomeMessageSchema; using fallback:",
			parsed.error.issues.slice(0, 3),
		);
	}
	const result: PolledMessage[] = [];
	for (const entry of arr) {
		if (!isRecord(entry)) continue;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		const role = typeof entry.role === "string" ? entry.role.trim() : "";
		if (!id || !role) continue;
		const content = typeof entry.content === "string" ? entry.content : "";
		const createdAt =
			typeof entry.createdAt === "string" ? entry.createdAt : undefined;
		const runId = typeof entry.runId === "string" ? entry.runId : undefined;
		result.push({ id, role, content, runId, createdAt });
	}
	return result;
}

function extractMessageArray(payload: unknown): unknown[] {
	// Every CLI read runs as Code Mode, so what arrives here is the gateway
	// envelope `{ executionId, result, logs }` and the messages live under
	// `result`. Digging for `messages` at the ROOT of that envelope found nothing
	// on every real payload, which is why a delegated tedi's async-completion
	// answer never reached the REPL transcript.
	const value = normalizeCodeResult(payload).value;
	if (Array.isArray(value)) return value;
	if (!isRecord(value)) return [];
	for (const key of ["messages", "data", "items", "results"]) {
		if (Array.isArray(value[key])) return value[key] as unknown[];
	}
	return [];
}

export interface ConversationPollerOptions {
	/** Called once per new assistant message (never called with already-seen ids). */
	onNewAssistantMessage: (msg: PolledMessage) => void;
	/** Called when a poll errors (fail-soft; do not crash). */
	onError?: (error: unknown) => void;
	/** How often to poll in ms. Default: 4 000. */
	intervalMs?: number;
	/**
	 * How long an in-flight dispatch suppresses polling, in ms. Default: 120 000
	 * (the foreground settlement budget). This reader is a recovery path, not a
	 * competing live-feed loop.
	 * After this grace period the poller polls even while a dispatch is
	 * in-flight so a server-settled-but-CLI-blind turn still surfaces.
	 */
	inflightGraceMs?: number;
	/** Read messages for this conversation. */
	conversationId: string;
	/** Fetch function — takes conversationId, returns the raw MCP payload. */
	readMessages: (conversationId: string) => Promise<unknown>;
	/** REPL-start epoch ms; messages older than this never surface. Default: now. */
	sinceTs?: number;
}

/** Mutable state shared by the polling loop and page processor. */
export interface PollerState {
	/** Message ids already shown/seeded — the authoritative dedup gate. */
	seen: Set<string>;
	/**
	 * Home run ids whose output messages were already committed by the dispatch
	 * path.  Any assistant message whose runId is in this set is skipped so a
	 * dispatch-settled answer never appears twice in the transcript.
	 */
	seenRunIds: Set<string>;
	/** >0 when a dispatch is in-flight; poller skips ticks within the grace window. */
	inflightCount: number;
	/** Epoch ms when the current in-flight window started (undefined = idle). */
	inflightSince?: number;
	/**
	 * Epoch ms of REPL session start. Messages created before this never surface
	 * (the authoritative guard against bursting pre-existing history). Undefined
	 * disables the time gate (used by pure tests that drive createdAt-less msgs).
	 */
	sinceTs?: number;
}

/**
 * Process one page of messages against the current state.
 *
 * Marks handled messages as seen and returns new assistant messages to surface.
 */
export function processPollPage(
	payload: unknown,
	state: PollerState,
): PolledMessage[] {
	const messages = parseHomeMessagesPayload(payload);
	// Messages arrive newest-first from the API; reverse for chronological
	// delivery so multiple proactive messages appear in order.
	const chronological = [...messages].reverse();
	const surfaced: PolledMessage[] = [];
	for (const msg of chronological) {
		if (state.seen.has(msg.id)) continue;
		// Only surface assistant messages — user messages are the operator's
		// own input and are already in the transcript.
		if (msg.role !== "assistant") {
			state.seen.add(msg.id);
			continue;
		}
		// A content-less assistant row is never worth a transcript line. Home
		// serves one for a delegation whose lifecycle NARRATION was collapsed
		// into the structured delegation metadata (apps/api
		// `kernel/home-narration.ts`): the row survives so Tedix OS can render its
		// receipt from that metadata, but the CLI has no receipt row and would
		// print a blank turn.
		if (msg.content.trim().length === 0) {
			state.seen.add(msg.id);
			continue;
		}
		// Never surface messages that predate the REPL session — this is the
		// authoritative guard against bursting old conversation history on
		// startup (the SEEN seed is only a backstop, capped at 50). A genuine
		// proactive delivery (INBOX_WAKE) is created DURING the session, so its
		// createdAt is always > sinceTs.
		if (msg.createdAt && state.sinceTs !== undefined) {
			const ts = Date.parse(msg.createdAt);
			if (Number.isFinite(ts) && ts < state.sinceTs) {
				state.seen.add(msg.id);
				continue;
			}
		}
		// Skip messages whose run was already committed by the dispatch path.
		if (msg.runId && state.seenRunIds.has(msg.runId)) {
			state.seen.add(msg.id);
			continue;
		}
		state.seen.add(msg.id);
		surfaced.push(msg);
	}
	return surfaced;
}
