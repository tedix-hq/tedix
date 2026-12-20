import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { asString } from "./chat-card-data";

/** Compact previews (args/result/error) are clamped to this many characters. */
const PREVIEW_MAX_LENGTH = 160;

/**
 * One-line preview of an arbitrary payload value. Strings render verbatim
 * (whitespace collapsed); everything else is JSON. Returns null for
 * empty/absent values so callers can skip the row entirely — the Home tool
 * event path persists NO args/result previews, so null is the common case.
 *
 * The value is tool-authored, so it goes through `sanitizeUntrustedText`
 * BEFORE the clamp: stripping afterwards would let an invisible control eat
 * budget the operator never sees, and a control cut in half by the clamp is
 * still a control.
 */
export function compactPreview(
	value: unknown,
	max: number = PREVIEW_MAX_LENGTH,
): string | null {
	if (value === null || value === undefined) return null;
	let text: string;
	if (typeof value === "string") {
		text = value;
	} else {
		try {
			text = JSON.stringify(value) ?? String(value);
		} catch {
			text = String(value);
		}
	}
	text = sanitizeUntrustedText(text).replace(/\s+/g, " ").trim();
	if (!text) return null;
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

type ToolCallStatus = "running" | "completed" | "failed";

export type ToolCallState = {
	toolCallId: string;
	/** Tool name from the event payload; "tool" until a frame carries one. */
	name: string;
	appSlug: string | null;
	status: ToolCallStatus;
	runId: string | null;
	/** The Home path persists no previews — these stay null there. */
	argsPreview: string | null;
	resultPreview: string | null;
	errorPreview: string | null;
	startedAt: string | null;
	endedAt: string | null;
	/** Derivable only when both started and terminal frames were seen. */
	durationMs: number | null;
};

export const TOOL_EVENT_KINDS: ReadonlySet<string> = new Set([
	"tool.started",
	"tool.completed",
	"tool.failed",
]);

function deriveDurationMs(
	startedAt: string | null,
	endedAt: string | null,
): number | null {
	if (!startedAt || !endedAt) return null;
	const start = Date.parse(startedAt);
	const end = Date.parse(endedAt);
	if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
	return end - start;
}

/**
 * Folds an event feed into per-tool-call state keyed by `toolCallId`
 * (insertion-ordered by first appearance). Idempotent under re-delivery —
 * event ids are deterministic per (kind, toolCallId), so replaying a frame is
 * a plain overwrite. Out-of-order safe: a terminal frame arriving before its
 * `tool.started` wins on status; the late `tool.started` only backfills
 * startedAt/name/args. `toolCallId` is read from the top-level column when the
 * feed came from `readRunEvents`, falling back to `payload.toolCallId` — the
 * stream row only carries it inside the payload.
 */
export function mergeToolEvents(
	frames: readonly RuntimeStreamEvent[],
): Map<string, ToolCallState> {
	const byCall = new Map<string, ToolCallState>();
	for (const frame of frames) {
		if (!TOOL_EVENT_KINDS.has(frame.kind)) continue;
		const payload: Record<string, unknown> = frame.payload ?? {};
		const toolCallId = frame.toolCallId ?? asString(payload.toolCallId);
		if (!toolCallId) continue;
		let state = byCall.get(toolCallId);
		if (!state) {
			state = {
				toolCallId,
				name: "tool",
				appSlug: null,
				status: "running",
				runId: null,
				argsPreview: null,
				resultPreview: null,
				errorPreview: null,
				startedAt: null,
				endedAt: null,
				durationMs: null,
			};
			byCall.set(toolCallId, state);
		}
		const name = asString(payload.name);
		if (name) state.name = name;
		const appSlug = asString(payload.appSlug);
		if (appSlug) state.appSlug = appSlug;
		if (frame.runId) state.runId = frame.runId;
		if (frame.kind === "tool.started") {
			// Never downgrade a terminal status on out-of-order arrival.
			state.startedAt = frame.createdAt;
			if ("args" in payload) {
				state.argsPreview = compactPreview(payload.args);
			}
		} else {
			state.status = frame.kind === "tool.completed" ? "completed" : "failed";
			state.endedAt = frame.createdAt;
			if (frame.kind === "tool.completed" && "result" in payload) {
				state.resultPreview = compactPreview(payload.result);
			}
			if (frame.kind === "tool.failed") {
				state.errorPreview =
					compactPreview(payload.error) ?? compactPreview(payload.result);
			}
		}
		state.durationMs = deriveDurationMs(state.startedAt, state.endedAt);
	}
	return byCall;
}

/**
 * Chronological order for the live tool-card block: earliest activity first
 * (startedAt, else endedAt for calls whose start frame never arrived),
 * insertion order preserved on ties.
 */
export function sortToolStates(
	states: Iterable<ToolCallState>,
): ToolCallState[] {
	return [...states].sort((a, b) => {
		const at = Date.parse(a.startedAt ?? a.endedAt ?? "") || 0;
		const bt = Date.parse(b.startedAt ?? b.endedAt ?? "") || 0;
		return at - bt;
	});
}

/**
 * Prunes tool frames of runs that have LEFT the active set — a completed
 * run's durable evidence lives in the transcript and run detail, so its live
 * cards must not accumulate below fresh messages in a long-lived tab.
 * `seenActive` (mutated) tracks which runs were ever observed active so a
 * not-yet-listed streaming run is never pruned prematurely. Returns whether
 * any frame was dropped.
 */
export function pruneDepartedRunFrames(
	frames: Map<string, RuntimeStreamEvent>,
	seenActive: Set<string>,
	activeRunIds: readonly string[],
): boolean {
	const active = new Set(activeRunIds);
	for (const runId of activeRunIds) seenActive.add(runId);
	let changed = false;
	// Deleting the current entry mid-iteration is safe for Set iterators.
	for (const runId of seenActive) {
		if (active.has(runId)) continue;
		seenActive.delete(runId);
		for (const [id, frame] of frames) {
			if (frame.runId === runId) {
				frames.delete(id);
				changed = true;
			}
		}
	}
	return changed;
}
