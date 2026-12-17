import {
	callRpc,
	type FetcherLike,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import {
	type HomeRunSet,
	HomeRunSetSchema,
} from "@tedix/api-contract/schemas/kernel-runs";
import {
	type RuntimeStreamReadOutput,
	RuntimeStreamReadOutputSchema,
} from "@tedix/api-contract/schemas/runtime-submissions";
import { CapnRequestError } from "./request-error";
import { parseOrThrow } from "./session-input";
import type { CapnChatSessionInit, CapnSessionEnv } from "./session-root";
import type { SubscriptionCap } from "./subscription-cap";
import { TokenBucket } from "./token-bucket";

/** Token-bucket capacity: calls allowed per window. */
const RATE_LIMIT_CALLS = 30;
/** Token-bucket window in milliseconds. */
const RATE_LIMIT_WINDOW_MS = 10_000;

/**
 * Shared per-session internals. A plain class (NOT an RpcTarget): it is only
 * ever referenced from `#`-private fields, so it is unreachable over RPC.
 */
export class SessionCore {
	readonly env: CapnSessionEnv;
	readonly hostTenantId: string | null;
	readonly credentialHeaders: Record<string, string>;
	readonly subscriptions = new Set<SubscriptionCap>();
	readonly sleep: (ms: number) => Promise<void>;
	readonly retryDelayMs: number | undefined;
	disposed = false;
	readonly #bucket: TokenBucket;

	constructor(init: CapnChatSessionInit) {
		this.env = init.env;
		this.hostTenantId = init.hostTenantId;
		// Defense in depth beyond mount.ts's allowlist: the host asserts the
		// tenant, so a caller-supplied override never rides through (mirrors
		// proxyApiRequest's delete-then-set).
		this.credentialHeaders = Object.fromEntries(
			Object.entries(init.credentialHeaders).filter(
				([name]) => name.toLowerCase() !== "x-tedix-tenant-id",
			),
		);
		const now = init.now ?? (() => Date.now());
		this.sleep =
			init.sleep ??
			((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
		this.retryDelayMs = init.retryDelayMs;
		this.#bucket = new TokenBucket(RATE_LIMIT_CALLS, RATE_LIMIT_WINDOW_MS, now);
	}

	ensureLive(): void {
		if (this.disposed) {
			throw new CapnRequestError("Cap'n Web session is disposed");
		}
	}

	/** Per-session call rate cap over every RPC-visible capability method. */
	takeToken(): void {
		if (!this.#bucket.take()) {
			throw new CapnRequestError(
				`Rate limit exceeded: at most ${RATE_LIMIT_CALLS} calls per ${RATE_LIMIT_WINDOW_MS}ms per session`,
			);
		}
	}

	/**
	 * Forward one call to a canonical kernelRuntime handler in apps/api with
	 * the caller's credentials plus the host-asserted tenant. `retry` is only
	 * ever passed for read-only verbs; mutations take the fail-closed default
	 * of exactly one attempt.
	 */
	async call<T>(
		path: string,
		input: unknown,
		options: { retry?: number; timeoutMs?: number } = {},
	): Promise<T> {
		const service = this.env.API_SERVICE;
		if (!service) {
			throw new Error(
				"API_SERVICE binding is absent — the Cap'n Web projection requires the deployed API service",
			);
		}
		const headers: Record<string, string> = { ...this.credentialHeaders };
		if (this.hostTenantId) headers["X-Tedix-Tenant-Id"] = this.hostTenantId;
		return callRpc<T>(path, input, {
			apiUrl: "https://api",
			fetch: serviceBindingFetch(service),
			headers,
			timeoutMs: options.timeoutMs ?? 15_000,
			...(options.retry === undefined ? {} : { retry: options.retry }),
			...(this.retryDelayMs === undefined
				? {}
				: { retryDelayMs: this.retryDelayMs }),
		});
	}

	/**
	 * Which run to follow next.
	 *
	 * `readRunSet` returns runs NEWEST-FIRST, so the run created immediately
	 * after `afterRunId` sits at its index minus one. Following that link
	 * instead of re-resolving "the current run" is what makes run rollover
	 * exact:
	 *
	 * - `afterRunId === null` (fresh subscribe): the active run, else the most
	 *   recent one, else nothing yet.
	 * - `afterRunId` is the newest run (index 0): nothing new — wait. The
	 *   pilot's version returned the newest run here, which is the run that
	 *   just closed, so the pump re-read it from offset 0 forever: an infinite
	 *   duplicate loop on every conversation whose run ended.
	 * - `afterRunId` fell off the newest page (a conversation that rolled >50
	 *   runs while this socket polled): follow the active run if there is one.
	 *   The live tail owes the client NOW; the durable transcript owns history
	 *   (the same doctrine the client's `since` storm guard encodes).
	 */
	async nextRunId(
		conversationId: string,
		afterRunId: string | null,
	): Promise<string | null> {
		const runSet = await this.readRunSet(conversationId);
		if (afterRunId === null) {
			return runSet.activeRunIds[0] ?? runSet.runs[0]?.id ?? null;
		}
		const index = runSet.runs.findIndex((run) => run.id === afterRunId);
		if (index === -1) return runSet.activeRunIds[0] ?? null;
		return runSet.runs[index - 1]?.id ?? null;
	}

	async readRunSet(conversationId: string): Promise<HomeRunSet> {
		const output = await this.call<{ runSet: unknown }>(
			"kernelRuntime/readRunSet",
			{ conversationId, summary: true, includeSettledCharges: false },
			{ retry: 0 },
		);
		return parseOrThrow(HomeRunSetSchema, output.runSet, "readRunSet result");
	}

	/**
	 * One durable-offset page of a run's events — `readRunEvents`'s documented
	 * offset/nextOffset resume contract. Parsed because the receipt controls
	 * the pump loop.
	 */
	async readRunEventsPage(
		runId: string,
		offset: number,
		waitMs: number,
	): Promise<RuntimeStreamReadOutput> {
		const output = await this.call<unknown>(
			"kernelRuntime/readRunEvents",
			{ runId, offset, ...(waitMs > 0 ? { waitMs } : {}) },
			{ retry: 1, timeoutMs: waitMs + 15_000 },
		);
		return parseOrThrow(
			RuntimeStreamReadOutputSchema,
			output,
			"readRunEvents result",
		);
	}

	/**
	 * One offset page of the conversation's RUN-FREE events — the lane that
	 * carries `conversation.updated` overlays and the delete tombstone frame.
	 */
	async readConversationEventsPage(
		conversationId: string,
		offset: number,
		waitMs: number,
	): Promise<RuntimeStreamReadOutput> {
		const output = await this.call<unknown>(
			"kernelRuntime/readConversationEvents",
			{ conversationId, offset, ...(waitMs > 0 ? { waitMs } : {}) },
			{ retry: 1, timeoutMs: waitMs + 15_000 },
		);
		return parseOrThrow(
			RuntimeStreamReadOutputSchema,
			output,
			"readConversationEvents result",
		);
	}
}
