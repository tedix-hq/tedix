import { cyan, green, red, yellow } from "./format-colors";
import { type ColorMode, stripControlChars } from "./terminal";

export function shortId(id: unknown): string {
	return typeof id === "string" && id.length >= 8 ? id.slice(0, 8) : "—";
}

export function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function dispositionPaint(
	disposition: string,
	color: ColorMode,
): string {
	if (disposition === "completed") return green(disposition, color);
	if (disposition === "cancelled") return red(disposition, color);
	if (disposition === "proposed") return yellow(disposition, color);
	return cyan(disposition, color);
}

/** Short, column-friendly principal label: `agent:1a2b3c4d`. */
export function principalLabel(type: unknown, id: unknown): string {
	const rawId = typeof id === "string" ? stripControlChars(id).trim() : "";
	if (!rawId) return "—";
	const rawType =
		typeof type === "string" ? stripControlChars(type).trim() : "";
	const kind = rawType === "external_agent" ? "agent" : rawType || "?";
	return `${kind}:${rawId.length > 8 ? rawId.slice(0, 8) : rawId}`;
}

/** `2026-08-28T18:00:00.000Z` → `2026-08-28 18:00` (16 visible columns). */
export function timestampCell(value: unknown): string {
	if (typeof value !== "string" || value.length < 16) return "—";
	return `${value.slice(0, 10)} ${value.slice(11, 16)}`;
}
