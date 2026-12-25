import { RpcCallError } from "@tedix/api-client/internal";
import { rateLimitRetryDelay } from "@/lib/work-refresh";

/** Pause after a failed pump turn before the same turn is retried. */
export const SUBSCRIBE_ERROR_DELAY_MS = 2_000;

export function isAccessDenied(error: unknown): boolean {
	return (
		error instanceof RpcCallError &&
		(error.status === 401 || error.status === 403)
	);
}

export function isTransientReadFailure(error: unknown): boolean {
	return (
		error instanceof RpcCallError &&
		(error.status === 429 || error.status >= 500)
	);
}

export function pollRetryDelay(failures: number, error?: unknown): number {
	const rateLimitDelay = rateLimitRetryDelay(error);
	if (rateLimitDelay !== undefined) return rateLimitDelay;
	return Math.min(
		30_000,
		SUBSCRIBE_ERROR_DELAY_MS * 2 ** Math.min(failures - 1, 4),
	);
}
