import type { Query } from "@tanstack/react-query";
import { LIVE_QUERY_META } from "@/lib/live-meta";
const WORK_READ_RETRIES = 2;
// The API answers 503 when its database is briefly busy. Those spells last
// several seconds, so one more, later try rides them out.
const WORK_READ_BUSY_RETRIES = 3;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

/** The API's ordinary rate limit resets after 60 s. Stagger tabs after it. */
export function rateLimitRetryDelay(error: unknown): number | undefined {
	if (isRateLimited(error))
		return RATE_LIMIT_COOLDOWN_MS + Math.random() * 5_000;
}

function isRateLimited(error: unknown): boolean {
	const { code, status } = (error ?? {}) as { code?: string; status?: number };
	return code === "TOO_MANY_REQUESTS" || status === 429;
}

export function isCoolingDown(query: Query): boolean {
	return (
		(query.state.fetchStatus !== "idle" &&
			isRateLimited(query.state.fetchFailureReason)) ||
		(isRateLimited(query.state.error) &&
			Date.now() - query.state.errorUpdatedAt < RATE_LIMIT_COOLDOWN_MS)
	);
}

export function retryWorkRead(failures: number, error: unknown): boolean {
	const { code, data } = (error ?? {}) as {
		code?: string;
		data?: { retryable?: boolean };
	};
	if (isRateLimited(error) && data?.retryable === false) return false;
	return (
		failures <
			(code === "SERVICE_UNAVAILABLE"
				? WORK_READ_BUSY_RETRIES
				: WORK_READ_RETRIES) &&
		![
			"UNAUTHORIZED",
			"FORBIDDEN",
			"NOT_FOUND",
			"BAD_REQUEST",
			"CONFLICT",
		].includes(code ?? "")
	);
}

/**
 * A live repository inspection the lane runner has not answered yet. The API
 * waits briefly, then reports the open claim with a retry delay; repeating
 * the same request reads the runner's answer once it arrives.
 */
function pendingInspectionRetryMs(error: unknown): number | undefined {
	const { code, data } = (error ?? {}) as { code?: string; data?: unknown };
	if (code !== "CONFLICT" || !data || typeof data !== "object") return;
	const { reason, retryAfterMs } = data as Record<string, unknown>;
	if (reason !== "inspection_pending") return;
	return typeof retryAfterMs === "number" && retryAfterMs > 0
		? Math.min(retryAfterMs, 10_000)
		: 3_000;
}

/** The claim stays open 90 s; each try waits up to 8 s plus the retry delay. */
const PENDING_INSPECTION_RETRIES = 8;

export function retryRepositoryInspection(
	failures: number,
	error: unknown,
): boolean {
	return pendingInspectionRetryMs(error) !== undefined
		? failures < PENDING_INSPECTION_RETRIES
		: retryWorkRead(failures, error);
}

export function repositoryInspectionRetryDelay(
	attempt: number,
	error: unknown,
): number {
	return pendingInspectionRetryMs(error) ?? workRetryDelay(attempt, error);
}

/** Equal jitter prevents a returning tab from joining a synchronized retry burst. */
export function workRetryDelay(attempt: number, error?: unknown): number {
	const rateLimitDelay = rateLimitRetryDelay(error);
	if (rateLimitDelay !== undefined) return rateLimitDelay;
	const ceiling = Math.min(30_000, 2_000 * 2 ** attempt);
	return ceiling / 2 + (Math.random() * ceiling) / 2;
}

/** Retain TanStack's same-key cache on errors; never carry decisions across keys. */
export const workRefreshOptions = {
	meta: LIVE_QUERY_META,
} as const;
