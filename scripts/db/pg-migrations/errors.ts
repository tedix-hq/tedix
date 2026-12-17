/** A refused or failed schema rollout; `status` is the HTTP status callers report. */
export class RolloutError extends Error {
	constructor(
		message: string,
		readonly status: number = 500,
	) {
		super(message);
	}
}

/** Lock wait timeouts (55P03) and deadlocks (40P01) succeed on a later attempt. */
export function isRetryableLockError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	if (code === "55P03" || code === "40P01") return true;
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /lock timeout|deadlock detected/i.test(message);
}
