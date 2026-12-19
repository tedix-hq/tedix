import { scrubText } from "@tedix/context-core/trace-safety";

export function oneLine(value: unknown, max = 200): string {
	const text =
		typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function errorText(error: unknown): string {
	return oneLine(
		scrubText(error instanceof Error ? error.message : String(error)),
		600,
	);
}
