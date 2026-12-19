import pg from "pg";
import { logConnectRetry, logQueryFailure } from "../utils/query-failure";

/**
 * Connections one scope may open. A query or batch waits for a free
 * one (CONNECT_TIMEOUT_MS, then once more) and then fails. With one
 * connection, a single slow or abandoned
 * statement made every other query of its request wait behind it (14 Dec 2026:
 * Clef reads behind a routing aggregate, inserts behind abandoned recall
 * arms). Extra connections open only when a query has waited
 * `SCOPE_CONNECTION_SPILL_MS` for a busy one, and close after 5 s idle;
 * Hyperdrive does not limit Worker-side connections.
 */
export const SCOPE_CONNECTIONS = 3;
/**
 * Hyperdrive connects take at most ~3.6 s (p99 2.3 s, 15 Dec 2026), but a few
 * sockets never answer and held their query, plus every query queued behind
 * them, for the full wait. A query that never reached Postgres is retried once
 * on a fresh connection, so the total wait stays at 10 s.
 */
export const CONNECT_TIMEOUT_MS = 5_000;
const NEVER_SENT = new Set([
	"timeout exceeded when trying to connect",
	"Connection terminated due to connection timeout",
]);
/**
 * Connection-level failures after the query may have been sent: Hyperdrive's
 * own errors (SQLSTATE 58000, e.g. it could not get an origin connection),
 * connection exceptions (class 08) and server shutdown (57P01-57P03), or a
 * socket dropped mid-query, including the Workers runtime's "Network
 * connection lost." (19 Dec 2026: a projects read failed apps.getBySlugWithTools
 * with a 500). Only a plain SELECT is resent after one.
 */
const CONNECTION_LOST = new Set([
	"Connection terminated unexpectedly",
	"Client has encountered a connection error and is not queryable",
]);
const NETWORK_LOST = /^Network connection lost\.?$/;
const READ_ONLY = /^\s*select\b/i;

function isConnectionLevel(error: unknown): boolean {
	for (let depth = 0; error instanceof Error && depth < 4; depth++) {
		const code = (error as { code?: unknown }).code;
		if (
			CONNECTION_LOST.has(error.message) ||
			NETWORK_LOST.test(error.message) ||
			(typeof code === "string" &&
				(code === "58000" || code.startsWith("08") || /^57P0[123]$/.test(code)))
		)
			return true;
		error = error.cause;
	}
	return false;
}

/**
 * Run a query, retrying it once when it never reached Postgres (on a fresh
 * connection), or when a SELECT failed at the connection level. Logs the
 * failure only after the retry also fails, unless the caller logs it.
 */
export async function queryWithConnectRetry<T>(
	attempt: () => Promise<T>,
	text: string | undefined,
	/** False once the pool closed: a resend would only fail on the ended pool. */
	canRetry: () => boolean = () => true,
	logFailure = true,
): Promise<T> {
	try {
		return await attempt();
	} catch (error) {
		const retry =
			canRetry() &&
			error instanceof Error &&
			(NEVER_SENT.has(error.message) ||
				(READ_ONLY.test(text ?? "") && isConnectionLevel(error)));
		if (!retry) {
			if (logFailure) logQueryFailure(error, "postgres.query", { text });
			throw error;
		}
		logConnectRetry(error, text);
	}
	try {
		return await attempt();
	} catch (error) {
		if (logFailure)
			logQueryFailure(error, "postgres.query", { text, attempt: 2 });
		throw error;
	}
}

/**
 * How long a query waits for a busy connection before opening another.
 * pg.Pool binds a query to the connection it opens for it, so an overlap of
 * two 10 ms reads waited for a new Hyperdrive connection, which sometimes
 * takes 1-2 s, and the scope's close then waited for it too (15 Dec 2026:
 * every tedis.get over 2 s).
 */
export const SCOPE_CONNECTION_SPILL_MS = 50;

/**
 * How long a connect waits before a second connection races it. Hyperdrive
 * connects usually finish in tens of milliseconds, but about 6% of tedix-api
 * requests waited 1-2.7 s for one (15 Dec 2026, Work b49de8c6); a fresh
 * connection started after this delay almost always connects first.
 */
export const CONNECT_HEDGE_MS = 250;

/**
 * Longest a closing scope waits for its active queries: two connect waits
 * (CONNECT_TIMEOUT_MS each) plus a statement.
 */
export const CLOSE_DRAIN_LIMIT_MS = 15_000;

/**
 * A pg.Pool that reuses a soon-free connection before opening another, and
 * races a second connection against one that is slow to connect.
 */
export class ScopePool extends pg.Pool {
	readonly #waiting: (() => void)[] = [];
	/** Queries started and not yet settled, including a pending resend. */
	#active = 0;
	/** Woken when a query settles or a client is released or removed. */
	#onSettle: (() => void)[] = [];
	/** Called when a second connection starts racing a slow one. */
	onHedge?: () => void;

	constructor(config?: pg.PoolConfig) {
		super(config);
		// pg.Pool emits this before returning the client to its idle list.
		this.on("release", () => {
			const next = this.#waiting.shift();
			if (next) queueMicrotask(next);
			this.#settle();
		});
		this.on("remove", () => this.#settle());
	}

	#settle() {
		const waiters = this.#onSettle;
		this.#onSettle = [];
		for (const wake of waiters) wake();
	}

	/** Count `promise` as an active query until it settles. */
	track<T>(promise: Promise<T>): Promise<T> {
		this.#active++;
		return promise.finally(() => {
			this.#active--;
			this.#settle();
		});
	}

	override query(...args: unknown[]): never {
		const run = super.query as (...a: unknown[]) => unknown;
		const callback = args.at(-1);
		if (typeof callback === "function") {
			this.#active++;
			args[args.length - 1] = (...result: unknown[]) => {
				this.#active--;
				this.#settle();
				return callback(...result);
			};
			return run.apply(this, args) as never;
		}
		return this.track(run.apply(this, args) as Promise<unknown>) as never;
	}

	#busy() {
		return (
			this.#active > 0 ||
			this.waitingCount > 0 ||
			this.totalCount > this.idleCount
		);
	}

	/**
	 * End the pool once no query, resend or checked-out client is active.
	 * When one query of a `Promise.all` rejects, its siblings keep running and
	 * may send further queries; ending the pool under them failed each with
	 * "Cannot use a pool after calling end on the pool" (Work 768c36ec).
	 * Waits at most `limitMs`, then ends the pool regardless.
	 */
	async drainAndEnd(limitMs = CLOSE_DRAIN_LIMIT_MS): Promise<void> {
		const deadline = Date.now() + limitMs;
		while (!this.ending && Date.now() < deadline) {
			if (this.#busy()) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await new Promise<void>((resolve) => {
					this.#onSettle.push(resolve);
					timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
				});
				clearTimeout(timer);
				continue;
			}
			// A sibling sends its next query (or a resend) in the task after
			// the previous one settled; end only if none arrived.
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (!this.#busy()) break;
		}
		if (!this.ending) await this.end();
	}

	override connect(): Promise<pg.PoolClient>;
	override connect(callback: Parameters<pg.Pool["connect"]>[0]): void;
	override connect(...args: unknown[]): Promise<pg.PoolClient> | void {
		const hedged = this.#connectHedged();
		const callback = args[0];
		if (typeof callback !== "function") return hedged;
		hedged.then(
			(client) => callback(undefined, client, client.release),
			(error: unknown) => callback(error, undefined, () => undefined),
		);
	}

	#connectHedged(): Promise<pg.PoolClient> {
		return new Promise<pg.PoolClient>((resolve, reject) => {
			let settled = false;
			let attempts = 0;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const attempt = () => {
				attempts++;
				this.#acquire().then(
					(client) => {
						attempts--;
						if (settled) {
							// The slower connection stays in the pool for later queries.
							client.release();
							return;
						}
						settled = true;
						clearTimeout(timer);
						resolve(client);
					},
					(error: unknown) => {
						attempts--;
						if (settled || attempts > 0) return;
						settled = true;
						clearTimeout(timer);
						reject(error);
					},
				);
			};
			attempt();
			timer = setTimeout(() => {
				const max = this.options.max ?? SCOPE_CONNECTIONS;
				if (
					settled ||
					this.ending ||
					this.idleCount > 0 ||
					this.totalCount >= max
				)
					return;
				this.onHedge?.();
				attempt();
			}, CONNECT_HEDGE_MS);
		});
	}

	#acquire(): Promise<pg.PoolClient> {
		const max = this.options.max ?? SCOPE_CONNECTIONS;
		const connect = () =>
			(super.connect as () => Promise<pg.PoolClient>).call(this);
		if (
			this.idleCount > this.waitingCount ||
			this.totalCount === 0 ||
			this.totalCount >= max ||
			this.ending
		)
			return connect();
		const waited = new Promise<void>((resolve) => {
			const proceed = () => {
				clearTimeout(timer);
				const index = this.#waiting.indexOf(proceed);
				if (index >= 0) this.#waiting.splice(index, 1);
				resolve();
			};
			const timer = setTimeout(proceed, SCOPE_CONNECTION_SPILL_MS);
			this.#waiting.push(proceed);
		});
		return waited.then(connect);
	}
}
