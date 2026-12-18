/**
 * Cap'n Web browser-session capability root for OS Chat.
 *
 * A PROJECTION, not a product API: every capability method forwards to the
 * canonical `kernelRuntime` oRPC handlers in apps/api over the OS worker's
 * API_SERVICE binding. Cap'n Web adds no verb that oRPC lacks (ADR: no
 * browser-only business verbs) — it only changes the session transport, and
 * it is the only event transport (there is no SSE fallback lane). `worker.ts` gates the route server-side and `mount.ts`
 * refuses any upgrade that is not same-origin and authorizable in the host
 * tenant.
 *
 * Authority model (mirrors `worker.ts`'s `proxyApiRequest`): every forwarded
 * call carries the CALLER'S OWN credentials (Authorization/Cookie captured at
 * upgrade time) PLUS the host-asserted `X-Tedix-Tenant-Id`, so the HOSTNAME
 * decides the organization context and apps/api independently proves the
 * caller's membership in the asserted tenant. A client-supplied tenant
 * override can never enter: credential headers are allowlisted in `mount.ts`
 * and re-filtered here.
 *
 * Limits enforced in-root:
 * - {@link CAPN_MAX_LIVE_SUBSCRIPTIONS} live subscriptions per session.
 * - {@link MAX_MESSAGE_BYTES} serialized enqueue payload size.
 * - {@link RATE_LIMIT_CALLS} capability calls per {@link RATE_LIMIT_WINDOW_MS}
 *   (token bucket, continuous refill).
 * - Deterministic disposal: `SubscriptionCap` poll loops end when the client
 *   disposes the stub — capnweb invokes the target's `[Symbol.dispose]()`
 *   once every duplicate of the stub is disposed (verified against
 *   capnweb@0.11.1's README/types) — or when the session root disposes.
 *
 * Mutation contract: `enqueue` is NEVER retried internally. `callRpc`'s link
 * fails closed at retry 0, no retry option is passed, and no catch wraps the
 * call — an outcome-unknown transport failure propagates to the browser,
 * which owns the idempotency key and decides whether to re-send.
 *
 * Cursor contract: declared once in `./contract.ts` and implemented here.
 * `readRunEvents` is the canonical replay verb and its offsets are RUN-LOCAL,
 * so each wire position is an explicit `(runId, offset)` pair whose `offset`
 * is the NEXT offset to read. Overlapping runs retain a bounded position list;
 * a run absent from it starts at 0. Absence of a cursor means "from the start
 * of the current run" — there is no negative sentinel, so the
 * `nonnegative()` shape of `readRunEvents.offset` can never reject a
 * well-formed client.
 *
 * Contract binding: `CapnChatSession`, `ConversationCap` and `SubscriptionCap`
 * `implements` the interfaces in `./contract.ts`, which the browser derives its
 * stub types from. Drift between the halves is a compile error, and the
 * `_no*ExtraVerbs` assertions at the bottom of this file keep the RPC-visible
 * surface (everything public on an RpcTarget prototype is callable by the peer)
 * from growing silently.
 */

import type { FetcherLike } from "@tedix/api-client/internal";
import { RpcTarget } from "capnweb";
import type {
	CapnConversationApi,
	CapnSessionApi,
	CapnSubscriptionApi,
} from "./contract";
import { ConversationCap } from "./conversation-cap";
import { NonEmptyStringSchema, parseOrThrow } from "./session-input";
import { SessionCore } from "./session-core";
import type { SubscriptionCap } from "./subscription-cap";

/** Max serialized `enqueue` payload size in bytes (64 KiB). */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export interface CapnSessionEnv {
	/** Service binding to apps/api — the ONLY business-logic authority. */
	readonly API_SERVICE?: FetcherLike;
}

export interface CapnChatSessionInit {
	env: CapnSessionEnv;
	/**
	 * The host org's Descope tenant id resolved from the hostname by the OS
	 * worker. Asserted as `X-Tedix-Tenant-Id` on every forwarded call; apps/api
	 * proves membership and fails closed on a mismatch.
	 */
	hostTenantId: string | null;
	/**
	 * The caller's own forwarded credentials (Authorization/Cookie), captured
	 * from the upgrade request by `mount.ts`. Any tenant-override header is
	 * discarded here regardless of what the caller supplied.
	 */
	credentialHeaders: Record<string, string>;
	/** Injectable clock for the rate limiter (tests). */
	now?: () => number;
	/** Injectable pause for subscription pumps (tests). */
	sleep?: (ms: number) => Promise<void>;
	/** Injectable API retry delay (tests). */
	retryDelayMs?: number;
}

/**
 * The capability root handed to `newWorkersWebSocketRpcResponse` by `mount.ts`.
 * One
 * instance per WebSocket session, bound at construction to the host-resolved
 * tenant and the caller's forwarded credentials.
 */
export class CapnChatSession extends RpcTarget implements CapnSessionApi {
	#core: SessionCore;

	constructor(init: CapnChatSessionInit) {
		super();
		this.#core = new SessionCore(init);
	}

	/** Fresh canonical snapshot, with the caller's authority rechecked on every read. */
	async readAttention(
		utcOffsetMinutes = 0,
		workspaceId?: string,
	): Promise<
		import("@tedix/api-contract/schemas/work-attention").AttentionResult
	> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const { AttentionInputSchema } =
			await import("@tedix/api-contract/schemas/work-attention");
		return this.#core.call(
			"workAgentSessions/attention",
			parseOrThrow(
				AttentionInputSchema,
				{ utcOffsetMinutes, workspaceId },
				"attention input",
			),
		);
	}

	/** Proves the session and its caller authority still reach this Worker. */
	async ping(): Promise<void> {
		this.#core.ensureLive();
	}

	/** Open a conversation capability. All authority stays with apps/api. */
	openConversation(conversationId: string): ConversationCap {
		this.#core.ensureLive();
		this.#core.takeToken();
		const id = parseOrThrow(
			NonEmptyStringSchema,
			conversationId,
			"conversationId",
		);
		return new ConversationCap(this.#core, id, MAX_MESSAGE_BYTES);
	}

	/**
	 * Deterministic teardown: capnweb invokes this when the session's main
	 * stub is disposed (WebSocket close included) — every live subscription
	 * pump ends and retained callback stubs are released.
	 */
	[Symbol.dispose](): void {
		this.#core.disposed = true;
		// Set iteration is deletion-safe: each dispose() removes its own entry.
		for (const subscription of this.#core.subscriptions) {
			subscription.dispose();
		}
	}
}

// -----------------------------------------------------------------------------
// Compile-time RPC-surface conformance
// -----------------------------------------------------------------------------
//
// `implements` above proves each class SATISFIES the contract. These prove the
// converse — that no class exposes a verb the contract does not declare. Every
// public member of an RpcTarget prototype is callable by the peer, so an
// undeclared method is an undeclared authority; this turns adding one into a
// type error instead of a silent widening of the wire.

type ExtraVerbs<TClass, TContract> = Exclude<
	keyof TClass,
	keyof TContract | keyof RpcTarget
>;

const _noExtraSessionVerbs: [
	ExtraVerbs<CapnChatSession, CapnSessionApi>,
] extends [never]
	? true
	: never = true;
const _noExtraConversationVerbs: [
	ExtraVerbs<ConversationCap, CapnConversationApi>,
] extends [never]
	? true
	: never = true;
// `start()` is the registry-ordering hook ConversationCap calls in-process; it
// is deliberately part of the subscription's declared surface.
const _noExtraSubscriptionVerbs: [
	Exclude<ExtraVerbs<SubscriptionCap, CapnSubscriptionApi>, "start">,
] extends [never]
	? true
	: never = true;

void _noExtraSessionVerbs;
void _noExtraConversationVerbs;
void _noExtraSubscriptionVerbs;
