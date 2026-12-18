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

/**
 * A Postgres connection failed rather than the statement: SQLSTATE class 08
 * (e.g. 08006 connection_failure), server shutdown (57P01-57P03) or
 * Hyperdrive's own 58000. Checks the SQLSTATE of each error in the cause chain.
 */
export function isPostgresConnectionFailure(value: unknown): boolean {
	try {
		const seen = new Set<unknown>();
		for (
			let depth = 0;
			value && typeof value === "object" && depth < 8 && !seen.has(value);
			depth++
		) {
			seen.add(value);
			const { code, cause } = value as { code?: unknown; cause?: unknown };
			if (
				typeof code === "string" &&
				(/^08[0-9A-Z]{3}$/.test(code) ||
					/^57P0[123]$/.test(code) ||
					code === "58000")
			)
				return true;
			value = cause;
		}
		return false;
	} catch {
		return false;
	}
}

// A lost or unreachable Postgres connection, or a statement timeout. Match a
// driver error in the cause chain, never a substring of Drizzle's SQL or parameters.
export function isPostgresUnavailable(value: unknown): boolean {
	try {
		return (
			errorMessages(value).some((message) =>
				POSTGRES_UNAVAILABLE.has(message),
			) || isPostgresConnectionFailure(value)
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

/** An attempt ran past its own budget while the overall deadline remains. */
const ATTEMPT_OVER_BUDGET = Symbol("attempt over budget");

/**
 * Settle with the first read that answers, or with the last error once every
 * read failed, or with `onTimer` after `budgetMs`.
 */
function firstAnswer<T>(
	reads: readonly Promise<T>[],
	budgetMs: number,
	onTimer: () => unknown,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		let failed = 0;
		const timer = Number.isFinite(budgetMs)
			? setTimeout(() => finish(() => reject(onTimer())), budgetMs)
			: undefined;
		function finish(settle: () => void) {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			settle();
		}
		for (const read of reads)
			read.then(
				(value) => finish(() => resolve(value)),
				(error: unknown) => {
					failed += 1;
					if (failed === reads.length) finish(() => reject(error));
				},
			);
	});
}

export async function withTransientD1ReadRetry<T>(
	label: string,
	read: () => Promise<T>,
	options: {
		attempts?: number;
		delayMs?: number;
		timeoutMs?: number;
		/**
		 * How long one read may run before another starts alongside it, while
		 * attempts and the overall deadline remain. The slow read keeps running
		 * and still counts: whichever read answers first wins. Without it, one
		 * stalled read uses the whole deadline.
		 */
		attemptTimeoutMs?: number;
		/**
		 * A recently read value to serve when the read times out. Returning
		 * undefined keeps the timeout an error.
		 */
		onTimeout?: () => T | undefined;
	} = {},
): Promise<T> {
	const attempts = Math.max(1, options.attempts ?? 2);
	const delayMs = Math.max(0, options.delayMs ?? 150);
	for (const [name, value] of [
		["timeout", options.timeoutMs],
		["attempt timeout", options.attemptTimeoutMs],
	] as const)
		if (value !== undefined && (!Number.isFinite(value) || value <= 0))
			throw new Error(`D1 read ${name} must be positive and finite`);
	const startedAt = Date.now();
	const deadline =
		options.timeoutMs === undefined ? Infinity : startedAt + options.timeoutMs;
	const attemptTimeoutMs = options.attemptTimeoutMs ?? Infinity;
	// Reads started and not yet settled. A read cut at its attempt budget stays
	// here, so a later attempt races it instead of replaying it blind.
	const running = new Set<Promise<T>>();
	const start = () => {
		const pending = read();
		running.add(pending);
		pending.then(
			() => running.delete(pending),
			() => running.delete(pending),
		);
	};
	// D1 I/O cannot be canceled: a read still running when this returns keeps
	// running (its own connect retry too); the request's Postgres client stays
	// open until it settles.
	const release = () => {
		for (const pending of running) trackCoreStoreWork(pending.then(noop, noop));
		running.clear();
	};
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new D1ReadTimeoutError();
			start();
			const budget =
				attempt < attempts ? Math.min(remaining, attemptTimeoutMs) : remaining;
			const value = await firstAnswer([...running], budget, () =>
				budget < remaining ? ATTEMPT_OVER_BUDGET : new D1ReadTimeoutError(),
			);
			release();
			return value;
		} catch (error) {
			if (error === ATTEMPT_OVER_BUDGET) {
				console.warn(
					`[D1] slow read for ${label}; starting another alongside it (${attempt}/${attempts})`,
					{ operation: label, elapsedMs: Date.now() - startedAt },
				);
				continue;
			}
			lastError = error;
			if (
				error instanceof D1ReadTimeoutError ||
				!isTransientD1ReadError(error) ||
				attempt >= attempts ||
				Date.now() + delayMs >= deadline
			) {
				release();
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
