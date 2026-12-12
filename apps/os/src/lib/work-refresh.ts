const WORK_REFRESH_MS = 120_000;
const WORK_READ_RETRIES = 2;
// The API answers 503 when its database is briefly busy. Those spells last
// several seconds, so one more, later try rides them out.
const WORK_READ_BUSY_RETRIES = 3;

export function retryWorkRead(failures: number, error: unknown): boolean {
	const { code, data } = (error ?? {}) as {
		code?: string;
		data?: { retryable?: boolean };
	};
	if (code === "TOO_MANY_REQUESTS" && data?.retryable === false) return false;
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
	return pendingInspectionRetryMs(error) ?? workRetryDelay(attempt);
}

/** Equal jitter prevents a returning tab from joining a synchronized retry burst. */
export function workRetryDelay(attempt: number): number {
	const ceiling = Math.min(30_000, 2_000 * 2 ** attempt);
	return ceiling / 2 + (Math.random() * ceiling) / 2;
}

function canRefresh(): boolean {
	return !document.hidden;
}

/** Retain TanStack's same-key cache on errors; never carry decisions across keys. */
export const workRefreshOptions = {
	refetchInterval: (): number | false =>
		canRefresh() ? WORK_REFRESH_MS : false,
	refetchIntervalInBackground: false,
	refetchOnWindowFocus: canRefresh,
	refetchOnReconnect: canRefresh,
	retryOnMount: true,
} as const;
