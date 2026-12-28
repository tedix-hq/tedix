import { oneLine } from "@tedix/worker-kit/text";
import { scrubText } from "@tedix/context-core/trace-safety";

/** One line of an upstream value; "" when it is not a string. */
export function guestLine(value: unknown, max = 200): string {
	return typeof value === "string" ? oneLine(value, max) : "";
}

export function errorText(error: unknown): string {
	return guestLine(
		scrubText(error instanceof Error ? error.message : String(error)),
		600,
	);
}
