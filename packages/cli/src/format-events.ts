import { isRecord } from "@tedix/api-contract/utils/is-record";

import { cyan, dim, green, red, yellow } from "./format-colors";
import { snippet } from "./format-payloads";
import { stringValue } from "./home-payload-string";
import type { HomeRunEvent } from "./home-run-events";
import type { ColorMode } from "./terminal";

// ─── NDJSON event emitter ─────────────────────────────────────────────────────

/**
 * Emit one compact NDJSON line for the event, including its resume offset.
 * The default write fn sends to stdout; inject a custom writer for testing.
 */
export function emitEventNdjson(
	event: HomeRunEvent,
	write?: (line: string) => void,
): void {
	const line = JSON.stringify(event);
	const writeFn = write ?? ((l: string) => process.stdout.write(`${l}\n`));
	writeFn(line);
}

/**
 * Tool-call card classification for a run event — the ●/⎿ marker + a semantic
 * tone, grounded in the kernel runtime event kinds (TediRuntimeEventKindSchema).
 * `●` = a started/primary action, `⎿` = a result/sub-line, `·` = low-signal
 * infra. Pure + reused by the `tail` view (and, later, the live-turn cards).
 */
export type EventTone = "active" | "ok" | "error" | "warn" | "muted";

export function classifyEventCard(kind: string): {
	marker: string;
	tone: EventTone;
} {
	switch (kind) {
		case "tool.started":
		case "subagent.started":
		case "skill.used":
		case "skill.crystallized":
		case "decision.recorded":
		case "run.started":
		case "submission.attempt.started":
			return { marker: "●", tone: "active" };
		case "approval.requested":
			return { marker: "●", tone: "warn" };
		case "tool.completed":
		case "subagent.completed":
		case "step.completed":
		case "decision.completed":
		case "run.completed":
		case "artifact.created":
		case "approval.resolved":
		case "submission.admitted":
		case "submission.settled":
			return { marker: "⎿", tone: "ok" };
		case "tool.failed":
		case "subagent.failed":
		case "run.failed":
		case "run.canceled":
			return { marker: "⎿", tone: "error" };
		case "step.retry":
		case "submission.attempt.recovered":
		case "runtime.health_changed":
			return { marker: "⎿", tone: "warn" };
		default:
			// message.*/conversation.*/context.*/memory.*/task.* — infra noise.
			return { marker: "·", tone: "muted" };
	}
}

const EVENT_TONE_COLOR: Record<
	EventTone,
	(text: string, mode: ColorMode) => string
> = {
	active: cyan,
	ok: green,
	error: red,
	warn: yellow,
	muted: dim,
};

/**
 * A readable label for an event: the kind verbatim, plus a tool/subagent/skill
 * name dug from the payload when present (e.g. "tool.started · search_products").
 */
export function humanizeEventLabel(event: HomeRunEvent): string {
	const kind = event.kind ?? "event";
	const p = isRecord(event.payload) ? event.payload : {};
	const name =
		stringValue(p.toolName) ??
		stringValue(p.name) ??
		stringValue(p.skill) ??
		stringValue(p.tediLabel) ??
		stringValue(p.tediId) ??
		stringValue(p.subagentTediId);
	return name ? `${kind} · ${name}` : kind;
}

/**
 * Render a single run event as a ●/⎿ tool-call card: a toned marker + label,
 * then dim createdAt/offset context and an indented payload snippet.
 */
export function renderEventPretty(
	event: HomeRunEvent,
	mode: ColorMode = { enabled: false },
): string {
	const { marker, tone } = classifyEventCard(event.kind ?? "");
	const head = EVENT_TONE_COLOR[tone](
		`${marker} ${humanizeEventLabel(event)}`,
		mode,
	);
	const meta = [
		event.createdAt ? dim(event.createdAt, mode) : null,
		dim(`offset=${event.offset}`, mode),
	]
		.filter(Boolean)
		.join(" ");
	const header = meta ? `${head}  ${meta}` : head;
	const body = snippet(event.payload, 140);
	return body ? `${header}\n  ${body}` : header;
}
