import { trackCoreStoreWork } from "../core-store/scope";
import {
	hasLoggedQueryFailure,
	logQueryFailure,
	logQueryFallbackServed,
} from "./query-failure";

const noop = () => undefined;

function errorMessages(value: unknown): string[] {
	const seen = new Set<unknown>();
	const messages: string[] = [];
	for (
		let depth = 0;
		value && typeof value === "object" && depth < 8 && !seen.has(value);
		depth++
	) {
		seen.add(value);
		const error = value as { message?: unknown; cause?: unknown };
		if (typeof error.message === "string") messages.push(error.message);
		value = error.cause;
	}
	return messages;
}

export class D1ReadTimeoutError extends Error {
	constructor() {
		super("D1 identity read timed out");
		this.name = "D1ReadTimeoutError";
	}
}

const POSTGRES_UNAVAILABLE = new Set([
	"timeout exceeded when trying to connect",
	"Connection terminated due to connection timeout",
	"Connection terminated unexpectedly",
	"Client has encountered a connection error and is not queryable",
	"canceling statement due to statement timeout",
]);

// A lost or unreachable Postgres connection, or a statement timeout. Match a
// driver error in the cause chain, never a substring of Drizzle's SQL or parameters.
export function isPostgresUnavailable(value: unknown): boolean {
	try {
		return errorMessages(value).some((message) =>
			POSTGRES_UNAVAILABLE.has(message),
		);
	} catch {
		return false;
	}
}

export function isTransientD1ReadError(value: unknown): boolean {
	let message: string;
	try {
		message = errorMessages(value).join(" ");
	} catch {
		// An unreadable error is not evidence that retrying is safe.
		return false;
	}
	if (message.includes("D1_RESET")) return true;
	if (!message.includes("D1_ERROR")) return false;
	const lower = message.toLowerCase();
	return (
		lower.includes("network connection lost") ||
		lower.includes("failed to parse body as json") ||
		lower.includes("temporarily unavailable") ||
		lower.includes("overloaded") ||
		lower.includes("internal error") ||
		lower.includes("reset because its code was updated") ||
		lower.includes("exceeded timeout") ||
		lower.includes("timed out") ||
		lower.includes("object to be reset") ||
		lower.includes("sqlite_busy") ||
		lower.includes("database is locked")
	);
}

export async function withTransientD1ReadRetry<T>(
	label: string,
	read: () => Promise<T>,
	options: {
		attempts?: number;
		delayMs?: number;
		timeoutMs?: number;
		/**
		 * A recently read value to serve when the read times out. Returning
		 * undefined keeps the timeout an error.
		 */
		onTimeout?: () => T | undefined;
	} = {},
): Promise<T> {
	const attempts = Math.max(1, options.attempts ?? 2);
	const delayMs = Math.max(0, options.delayMs ?? 150);
	if (
		options.timeoutMs !== undefined &&
		(!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
	)
		throw new Error("D1 read timeout must be positive and finite");
	const startedAt = Date.now();
	const deadline =
		options.timeoutMs === undefined ? Infinity : startedAt + options.timeoutMs;
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let pending: Promise<T> | undefined;
			try {
				const remaining = deadline - Date.now();
				if (remaining <= 0) throw new D1ReadTimeoutError();
				return await (Number.isFinite(remaining)
					? Promise.race([
							(pending = read()),
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(new D1ReadTimeoutError()),
									remaining,
								);
							}),
						])
					: read());
			} catch (error) {
				// The abandoned read keeps running (its own connect retry too); the
				// request's Postgres client stays open until it settles.
				if (error instanceof D1ReadTimeoutError && pending)
					trackCoreStoreWork(pending.then(noop, noop));
				throw error;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		} catch (error) {
			lastError = error;
			// D1 I/O cannot be canceled: never replay a timed-out, still-running read.
			if (
				error instanceof D1ReadTimeoutError ||
				!isTransientD1ReadError(error) ||
				attempt >= attempts ||
				Date.now() + delayMs >= deadline
			) {
				const fallback =
					error instanceof D1ReadTimeoutError
						? options.onTimeout?.()
						: undefined;
				if (fallback !== undefined) {
					logQueryFallbackServed(label, {
						elapsedMs: Date.now() - startedAt,
						attempt,
					});
					return fallback;
				}
				if (options.timeoutMs !== undefined && !hasLoggedQueryFailure(error))
					logQueryFailure(error, label, {
						elapsedMs: Date.now() - startedAt,
						attempt,
						timedOut: error instanceof D1ReadTimeoutError,
					});
				throw error;
			}
			console.warn(
				`[D1] transient read failure for ${label}; retrying (${attempt}/${attempts})`,
				{ operation: label, elapsedMs: Date.now() - startedAt },
			);
			if (delayMs > 0) {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
		}
	}
	throw lastError;
}
