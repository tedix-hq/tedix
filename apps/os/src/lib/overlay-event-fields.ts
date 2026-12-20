import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { isChatRuntimePhase } from "@tedix/chat-transport/runtime-frames";
import type { StreamedPhase } from "./overlay-state";

function payloadRecord(event: RuntimeStreamEvent): Record<string, unknown> {
	const payload = event.payload;
	return payload !== null &&
		payload !== undefined &&
		typeof payload === "object"
		? (payload as Record<string, unknown>)
		: {};
}

/**
 * Reads a field the server may stamp either at the envelope top level or in
 * `payload`. The Cap'n Web parser strips unknown envelope fields, so phase
 * fields currently travel in `payload`.
 */
function eventField(event: RuntimeStreamEvent, name: string): unknown {
	const top = (event as unknown as Record<string, unknown>)[name];
	return top !== undefined ? top : payloadRecord(event)[name];
}

export function readStreamedPhase(
	event: RuntimeStreamEvent,
): StreamedPhase | null {
	if (event.kind !== "message.phase") return null;
	const phase = eventField(event, "phase");
	if (!isChatRuntimePhase(phase)) return null;
	const detail = eventField(event, "detail");
	const at = eventField(event, "at");
	const since =
		typeof at === "string" && Number.isFinite(Date.parse(at))
			? Date.parse(at)
			: Date.parse(event.createdAt);
	return {
		phase,
		detail: typeof detail === "string" && detail.trim() ? detail.trim() : null,
		since: Number.isFinite(since) ? since : Date.now(),
		sequence: typeof event.sequence === "number" ? event.sequence : 0,
	};
}

export function deltaStreamAttempt(event: RuntimeStreamEvent): number {
	const metadata = event.payload?.metadata;
	if (
		metadata !== null &&
		typeof metadata === "object" &&
		!Array.isArray(metadata)
	) {
		const attempt = (metadata as Record<string, unknown>).streamAttempt;
		if (
			typeof attempt === "number" &&
			Number.isInteger(attempt) &&
			attempt >= 0
		) {
			return attempt;
		}
	}
	return 0;
}

/** Marks assistant narration that the durable transcript drops or blanks. */
export function isHomeNarrationEvent(event: RuntimeStreamEvent): boolean {
	const metadata = event.payload?.metadata;
	if (
		metadata === null ||
		typeof metadata !== "object" ||
		Array.isArray(metadata)
	) {
		return false;
	}
	return (metadata as Record<string, unknown>).homeNarration !== undefined;
}

export function readPayloadString(
	payload: RuntimeStreamEvent["payload"],
	field: "role" | "content",
): string | null {
	const value = payload?.[field];
	return typeof value === "string" ? value : null;
}
