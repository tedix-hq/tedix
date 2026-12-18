/** Default fail-closed request-body ceiling. Runaway ~320K-token prompts are
 * well above this bound; normal ~65K-token turns remain below it. */
export const DEFAULT_MAX_AI_REQUEST_BYTES = 750_000;

const DEFAULT_AI_REQUEST_TIMEOUT_MS = 120_000;
const MIN_AI_REQUEST_TIMEOUT_MS = 5_000;
const MAX_AI_REQUEST_TIMEOUT_MS = 300_000;

export function resolveAiRequestTimeoutMs(value: string | undefined): number {
	if (!value) return DEFAULT_AI_REQUEST_TIMEOUT_MS;
	const parsed = Number(value);
	return Number.isFinite(parsed) &&
		parsed >= MIN_AI_REQUEST_TIMEOUT_MS &&
		parsed <= MAX_AI_REQUEST_TIMEOUT_MS
		? Math.round(parsed)
		: DEFAULT_AI_REQUEST_TIMEOUT_MS;
}

/** Stream timers share the existing absolute request ceiling across providers. */
export function resolveAiStreamDeadlines(value: string | undefined) {
	const totalMs = resolveAiRequestTimeoutMs(value);
	// First output and idle share the request ceiling: a model that reasons for
	// a long time before its first counted chunk, or a provider that buffers the
	// whole answer, must not be cut off earlier than it was before stream timers.
	return { totalMs, firstOutputMs: totalMs, idleMs: totalMs };
}

/** Preserve caller cancellation and add an independent upstream deadline. */
export function aiGatewayRequestSignal(
	signals: ReadonlyArray<AbortSignal | null | undefined>,
	timeoutMs: number,
): AbortSignal {
	return AbortSignal.any([
		...signals.filter((signal): signal is AbortSignal => signal != null),
		AbortSignal.timeout(timeoutMs),
	]);
}

export class AiRequestTooLargeError extends Error {
	constructor(
		readonly bytes: number,
		readonly limit: number,
	) {
		super(`AI request body exceeds cost guardrail (${bytes}/${limit} bytes)`);
		this.name = "AiRequestTooLargeError";
	}
}

export function resolveMaxAiRequestBytes(configured?: string): number {
	const normalized = Math.floor(Number(configured));
	return Number.isSafeInteger(normalized) && normalized > 0
		? normalized
		: DEFAULT_MAX_AI_REQUEST_BYTES;
}

/**
 * Checks the serialized byte size of bodies available in memory.
 * FormData and ReadableStream bodies are unchecked because their wire size
 * requires multipart serialization or reading the stream.
 */
export function assertAiRequestSize(
	body: BodyInit | null | undefined,
	configuredLimit?: string,
): void {
	if (body == null) return;
	let bytes: number | null = null;
	if (typeof body === "string")
		bytes = new TextEncoder().encode(body).byteLength;
	else if (body instanceof URLSearchParams)
		bytes = new TextEncoder().encode(body.toString()).byteLength;
	else if (body instanceof Blob) bytes = body.size;
	else if (body instanceof ArrayBuffer) bytes = body.byteLength;
	else if (ArrayBuffer.isView(body)) bytes = body.byteLength;
	if (bytes == null) return;
	const limit = resolveMaxAiRequestBytes(configuredLimit);
	if (bytes > limit) throw new AiRequestTooLargeError(bytes, limit);
}
