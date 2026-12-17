/**
 * MCP Worker — upstream (apps/api) availability handling.
 *
 * The gateway resolves apps and tools from apps/api over a Cloudflare service
 * binding. Two transient failure modes are expected and self-healing:
 *
 *   1. apps/api warming / replacing → oRPC `ORPCError` with `code:
 *      "SERVICE_UNAVAILABLE"` / `status: 503` (and the sibling 5xx classes).
 *   2. The `remote: true` service-binding RPC connection drops → a plain
 *      `Error` with `message: "Network connection lost."` and `retryable: true`
 *      (no code/status).
 *
 * Both should be absorbed by a short bounded retry, and — if still failing —
 * surfaced to the MCP client as `503 Service Unavailable` + `Retry-After`
 * (transient, please retry) rather than a bare `502 Bad Gateway` or an uncaught
 * Worker 500 (which read as "permanently broken"). Genuine 4xx (bad request,
 * not-found, forbidden) and app-not-found results must never be retried or
 * mapped to 503.
 */

import { createMcpLogger } from "./log";

const log = createMcpLogger("mcp.upstream");

/** Seconds advertised in `Retry-After` on a transient upstream-unavailable. */
export const UPSTREAM_RETRY_AFTER_SECONDS = 2;

/**
 * Deadline for one apps/api service-binding attempt.
 *
 * A request with no deadline can remain pending indefinitely. Because app
 * resolution and app-context loading deduplicate concurrent reads through
 * isolate-wide in-flight promises, one wedged service-binding call would then
 * pin every later request for that app until the Worker isolate recycled.
 *
 * Sized to survive an apps/api cold start, not just a warm call: a cold isolate
 * pays full module init (seconds of CPU), so a ~3s deadline makes both attempts
 * time out and the gateway answers 503 "Upstream unavailable" on every request.
 *
 * Reassess this timeout against measured API latency, not bundle bytes. Bring it
 * back down once cold start is cheap: a long deadline masks upstream slowness.
 */
export const UPSTREAM_ATTEMPT_TIMEOUT_MS = 12_000;

const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = 150;

interface UpstreamRetryOptions {
	operation?: string;
	resource?: string;
	timeoutMs?: number;
	maxAttempts?: number;
}

class UpstreamTimeoutError extends Error {
	readonly code = "GATEWAY_TIMEOUT";
	readonly status = 504;
	readonly retryable = true;

	constructor(timeoutMs: number) {
		super(`Upstream service binding timed out after ${timeoutMs}ms`);
		this.name = "UpstreamTimeoutError";
	}
}

function withUpstreamAttemptTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new UpstreamTimeoutError(timeoutMs));
		}, timeoutMs);
	});

	// Promise.race attaches a rejection handler to both contestants, but keep an
	// explicit handler on the service-binding promise too: it can settle after
	// the timeout winner and must never surface as an unhandled rejection.
	promise.catch(() => {});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * True only for transient apps/api unavailability — a 5xx oRPC error or a
 * dropped remote service-binding RPC. Rate limits remain a client outcome
 * for 503 mapping, but callers that only use this for retries can opt in.
 *
 * Duck-typed (no `instanceof ORPCError`) so it is robust across module-instance
 * boundaries and does not couple to the oRPC client's value export.
 */
export function isRetryableUpstreamError(
	error: unknown,
	{ retryRateLimit = false }: { retryRateLimit?: boolean } = {},
): boolean {
	if (!error || typeof error !== "object") return false;
	const e = error as {
		code?: unknown;
		status?: unknown;
		retryable?: unknown;
		message?: unknown;
		name?: unknown;
		response?: unknown;
	};

	// Shape A: ORPCError-like (carries numeric `status` and/or string `code`).
	// Respect the explicit HTTP outcome before inspecting transport markers.
	if (typeof e.status === "number") {
		if (e.status >= 500 || (retryRateLimit && e.status === 429)) return true;
		if (e.status >= 400) return false;
	}
	// A proxy/edge error may not carry an oRPC envelope. RPCLink throws it as a
	// MalformedResponseError carrying the raw response and its HTTP status.
	if (e.name === "MalformedResponseError") {
		const response = e.response;
		const status =
			response && typeof response === "object"
				? (response as { status?: unknown }).status
				: null;
		return (
			typeof status === "number" &&
			(status >= 500 || (retryRateLimit && status === 429))
		);
	}
	if (typeof e.code === "string") {
		if (
			e.code === "SERVICE_UNAVAILABLE" ||
			e.code === "BAD_GATEWAY" ||
			e.code === "GATEWAY_TIMEOUT" ||
			e.code === "INTERNAL_ERROR" ||
			e.code === "INTERNAL_SERVER_ERROR"
		) {
			return true;
		}
	}

	// Shape B: Cloudflare remote-RPC drop — plain Error, no code/status. The
	// runtime attaches `retryable: true`; fall back to the message because that
	// flag is non-standard and not guaranteed on every transport variant.
	if (e.retryable === true) return true;
	const message =
		typeof e.message === "string"
			? e.message
			: error instanceof Error
				? error.message
				: "";
	return /network connection lost/i.test(message);
}

/**
 * Run a READ-ONLY upstream call with a short bounded retry on transient
 * unavailability. Only ever wrap idempotent (GET) calls — a dropped connection
 * on a mutating call may have already committed server-side.
 *
 * Note: the oRPC client link already carries a one-shot retry plugin, so this
 * compounds to at most ~4 upstream attempts in the worst persistent case. Kept
 * to 2 attempts / 150ms precisely because the link absorbs one transient.
 */
export async function withUpstreamRetry<T>(
	fn: () => Promise<T>,
	options: UpstreamRetryOptions = {},
): Promise<T> {
	let lastError: unknown;
	const timeoutMs = options.timeoutMs ?? UPSTREAM_ATTEMPT_TIMEOUT_MS;
	const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await withUpstreamAttemptTimeout(
				Promise.resolve().then(fn),
				timeoutMs,
			);
		} catch (error) {
			lastError = error;
			if (error instanceof UpstreamTimeoutError) {
				log.warn("Upstream attempt timed out", {
					event: "attempt_timeout",
					outcome: "timeout",
					step: options.operation ?? "unknown",
					resourceKey: options.resource ?? "unknown",
					attempt,
					budgetMs: timeoutMs,
				});
			}
			if (attempt >= maxAttempts || !isRetryableUpstreamError(error)) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
		}
	}
	// Unreachable (the loop always returns or throws), but satisfies TS.
	throw lastError;
}

/**
 * `503 Service Unavailable` + `Retry-After` JSON response for a transient
 * upstream-unavailable condition. Use in place of a bare `502`/uncaught-500 so
 * MCP clients treat it as retryable rather than permanently broken.
 */
export function upstreamUnavailableResponse(): Response {
	return retryableResponse(
		"Upstream unavailable",
		"The API is temporarily unavailable. Please retry shortly.",
		"upstream_unavailable",
	);
}

/**
 * A `tools/call` the gateway could not prepare in time. Nothing ran, so the
 * caller may resend it at once.
 */
export function preToolDeadlineResponse(): Response {
	return retryableResponse(
		"gateway_pre_tool_deadline",
		"The gateway could not prepare this call in time. No action was executed. Please retry shortly.",
	);
}

/**
 * The same retryable `503` for an exception no route handled. Its own error
 * code keeps clients from resending automatically: unlike a pre-dispatch
 * refusal, a tool may already have run.
 */
export function unexpectedGatewayErrorResponse(): Response {
	return retryableResponse(
		"gateway_unexpected_error",
		"The gateway hit an unexpected error. Please retry shortly.",
	);
}

function retryableResponse(
	error: string,
	message: string,
	reason = error,
): Response {
	return new Response(
		JSON.stringify({
			error,
			message,
			retryAfter: UPSTREAM_RETRY_AFTER_SECONDS,
		}),
		{
			status: 503,
			headers: {
				"Content-Type": "application/json",
				"Retry-After": String(UPSTREAM_RETRY_AFTER_SECONDS),
				"X-Tedix-Failure-Reason": reason,
				// Never cacheable: a transient outage must not freeze a 503 behind
				// the Workers Cache tier (wrangler.jsonc `cache.enabled`) past the
				// moment apps/api recovers.
				"Cache-Control": "private, no-store",
			},
		},
	);
}
