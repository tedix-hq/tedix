import { createHash } from "node:crypto";

export function fail(message: string): never {
	throw new Error(`Runtime admission storage: ${message}`);
}
export function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		fail("invalid stored evidence");
	return value as Record<string, unknown>;
}
export function text(value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 512)
		fail("invalid identity");
	return value;
}
export function canonical(value: unknown): string {
	function normalize(v: unknown): unknown {
		if (v === null || typeof v === "boolean" || typeof v === "string") return v;
		if (typeof v === "number" && Number.isFinite(v)) return v;
		if (Array.isArray(v)) return v.map(normalize);
		const r = record(v);
		return Object.fromEntries(
			Object.keys(r)
				.sort()
				.map((k) => [k, normalize(r[k])]),
		);
	}
	return JSON.stringify(normalize(value));
}
export async function digest(value: string): Promise<string> {
	return Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
		),
		(b) => b.toString(16).padStart(2, "0"),
	).join("");
}
export function parse(value: string): Record<string, unknown> {
	try {
		return record(JSON.parse(value));
	} catch {
		fail("invalid persisted JSON");
	}
}
/** SDK give-up delivery is not a child's actual final result. */
export function assertStoredAgentToolDisposition(
	row: Record<string, unknown>,
): void {
	if (
		typeof row.run_id !== "string" ||
		!row.run_id ||
		!["completed", "error", "aborted"].includes(String(row.status)) ||
		typeof row.completed_at !== "number" ||
		!Number.isFinite(row.completed_at) ||
		(row.child_still_running !== null && row.child_still_running !== 0) ||
		(row.detached !== 0 && row.detached !== 1) ||
		(row.detached === 1 && typeof row.finish_delivered_at !== "number") ||
		(row.status === "completed" && typeof row.output_json !== "string") ||
		(row.status !== "completed" && typeof row.error_message !== "string")
	)
		fail("unknown external effect receipt");
	if (typeof row.output_json === "string") {
		try {
			JSON.parse(row.output_json);
		} catch {
			fail("unknown external effect receipt");
		}
	}
}
export function assertStoredTelegramDisposition(
	key: string,
	value: unknown,
): void {
	const r = record(value),
		operation = record(r.operation),
		turn = record(r.turn);
	const input = { turn: r.turn, thread: r.thread };
	if (
		r.version !== 1 ||
		r.stage !== "completed" ||
		key !== `tedix:pi:telegram:reply:${turn.operationId}` ||
		operation.operationId !== turn.operationId ||
		operation.kind !== "telegram" ||
		typeof turn.operationId !== "string" ||
		typeof turn.sessionKey !== "string" ||
		operation.sessionKey !== turn.sessionKey ||
		JSON.stringify(operation.input) !== JSON.stringify(input) ||
		operation.requestHash !==
			createHash("sha256").update(JSON.stringify(input)).digest("hex") ||
		!Object.hasOwn(r, "claim") ||
		!Array.isArray(r.chunks) ||
		r.chunks.length === 0 ||
		r.chunks.some((c) => typeof c !== "string") ||
		!Array.isArray(r.messageIds) ||
		r.messageIds.length !== r.chunks.length ||
		r.messageIds.some((id) => typeof id !== "string" || !id.trim()) ||
		r.nextChunk !== r.chunks.length ||
		r.error !== undefined
	)
		fail("unknown external effect receipt");
}
