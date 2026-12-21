import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stringValue } from "./home-payload-string";
import type { HomeRunEvent } from "./home-run-events";
import { stripControlChars } from "./terminal";

const ESCAPE = "\u001b";
const RESET = "\u001b[0m";
const SGR_DIGITS = "0123456789;";

/**
 * Identity and phase of a tool-activity row. A terminal cannot expand or
 * collapse a section, so the equivalent of a collapsed row is ONE line that is
 * replaced in place while the tool is in flight and committed when it ends.
 */
export interface ActivityRowPhase {
	key: string;
	phase: "start" | "end";
}

/**
 * Classify an event into the in-flight row it belongs to, or null when the row
 * is a one-shot that commits immediately.
 */
export function activityRowPhase(event: HomeRunEvent): ActivityRowPhase | null {
	const kind = event.kind ?? "";
	if (!/tool/i.test(kind)) return null;
	const payload = isRecord(event.payload) ? event.payload : {};
	const key =
		stringValue(payload.callId) ??
		stringValue(payload.toolCallId) ??
		stringValue(payload.id) ??
		stringValue(payload.name) ??
		stringValue(payload.toolName) ??
		kind;
	return { key, phase: /complet|fail|error/i.test(kind) ? "end" : "start" };
}

/** Measure a possibly-colored label in visible terminal columns. */
export function visibleWidth(value: string): number {
	return [...stripControlChars(value)].length;
}

/**
 * Clip a possibly-colored string to `max` visible columns, keeping SGR escapes
 * intact so a truncated live row never leaks a half-written escape sequence.
 */
export function clipVisible(text: string, max: number): string {
	if (max <= 0) return "";
	let out = "";
	let visible = 0;
	let index = 0;
	let sawEscape = false;
	while (index < text.length) {
		// Pass SGR color sequences through without spending a visible column, so a
		// clipped row never ends mid-escape.
		if (text[index] === ESCAPE && text[index + 1] === "[") {
			let end = index + 2;
			while (end < text.length && SGR_DIGITS.includes(text[end] as string)) {
				end++;
			}
			if (text[end] === "m") {
				sawEscape = true;
				out += text.slice(index, end + 1);
				index = end + 1;
				continue;
			}
		}
		const point = text.codePointAt(index);
		if (point === undefined) break;
		const glyph = String.fromCodePoint(point);
		if (visible + 1 > max) return `${out}…${sawEscape ? RESET : ""}`;
		out += glyph;
		visible += 1;
		index += glyph.length;
	}
	return out;
}

/**
 * Swap the first activity bullet for the animated frame, so an in-flight row
 * reads as live work without inventing a second row vocabulary.
 */
export function withSpinnerFrame(row: string, frame: string): string {
	const index = row.indexOf("·");
	if (index === -1) return row;
	return `${row.slice(0, index)}${frame}${row.slice(index + 1)}`;
}

/**
 * Collapse a streamed answer fragment to a single dim line: control characters
 * and newlines removed, and only the LAST `max` codepoints kept (prefixed with
 * "…") so the live line advances with the generation instead of scrolling.
 */
export function streamTailText(text: string, max: number): string {
	const clean = stripControlChars(text).replace(/\s+/g, " ").trim();
	if (max <= 1) return "";
	const codepoints = [...clean];
	if (codepoints.length <= max) return clean;
	return `…${codepoints.slice(codepoints.length - (max - 1)).join("")}`;
}
