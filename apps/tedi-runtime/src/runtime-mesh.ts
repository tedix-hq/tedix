import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import { resolveTediRuntimeIdentity } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { identityValue } from "./facet-turn-context";
import { TimeoutError, withTimeout } from "./with-timeout";

/**
 * Cross-tedi mesh loop guard. A peer message lands a real turn on the receiver,
 * whose model can (via cross-tedi MCP aggregation) call another peer's
 * `send_tedi_message` — so A→B→A ping-pong is possible. A strict per-chain
 * hop-count can't be threaded trustworthily across that model-tool vector (the
 * model would control the counter), so the guard is a per-DO sliding-window
 * ceiling on OUTBOUND mesh sends instead: race-free (single instance counter,
 * the DO is single-threaded), vector-agnostic, and it throttles any runaway
 * loop to a safe, ledger-visible rate while leaving normal peer messaging
 * untouched.
 */
const MESH_SEND_WINDOW_MS = 60_000;
const MESH_SEND_MAX_PER_WINDOW = 12;
const MESH_REPLY_TIMEOUT_MS = 30_000;

/**
 * Sliding-window timestamps of recent OUTBOUND mesh sends from one DO, used by
 * the {@link meshInject} loop guard ({@link MESH_SEND_MAX_PER_WINDOW} per
 * {@link MESH_SEND_WINDOW_MS}). Pruned on each send; bounded by the cap.
 */
export class MeshSendWindow {
	private times: number[] = [];

	/** Prune the window, then record `now` unless the cap is already reached. */
	tryAcquire(now: number): boolean {
		this.times = this.times.filter((t) => now - t < MESH_SEND_WINDOW_MS);
		if (this.times.length >= MESH_SEND_MAX_PER_WINDOW) return false;
		this.times.push(now);
		return true;
	}
}

/** The sending tedi: its hydrated identity, Worker env and send window. */
export interface MeshSender {
	env: Cloudflare.Env;
	state: { tediId: string; orgId: string };
	sendWindow: MeshSendWindow;
}

export interface MeshInjectInput {
	target: string;
	sessionKey: string;
	text: string;
	clientRequestId: string;
}

export type MeshInjectResult =
	| {
			ok: true;
			target: string;
			session_key: string;
			assistant: unknown;
	  }
	| { ok: false; error: string; status: number; retryable?: true };

/**
 * Resolve a mesh-inject TARGET tedi by slug / id / isolate_agent_id. Unlike
 * `resolveIdentityFromD1`, this also returns the `isolateAgentId` (the
 * deterministic DO name we address the peer by) and `runtimeKind` (mesh
 * inject is isolate-only; a container peer would be reached via systemNotify).
 */
async function resolveMeshTarget(
	env: Cloudflare.Env,
	lookup: string,
): Promise<{
	tediId: string;
	orgId: string;
	slug: string;
	isolateAgentId: string;
	runtimeKind: string;
} | null> {
	const key = identityValue(lookup);
	if (!key || key === "tedi") return null;
	const row = await readRuntimeReplicaFirst(env, (db) =>
		resolveTediRuntimeIdentity(db, key, true),
	);
	if (!row) return null;
	if (row.status === "paused") return null;
	return {
		tediId: row.id,
		orgId: row.orgId ?? "",
		slug: row.slug,
		isolateAgentId: row.isolateAgentId ?? row.slug,
		runtimeKind: row.runtimeKind ?? "agent",
	};
}

/**
 * Cross-tedi mesh inject. Delivers ONE message from THIS tedi (the caller,
 * already hydrated via `ensureIdentity`) into a PEER tedi's session and
 * returns the peer's reply. The peer runs the message through its OWN
 * durable loop (`runDurableChatTurn` via `/__internal/inject`) — the same session
 * harness, cognitive ledger, brain bridge, and MCP tools a Tedix OS chat turn
 * uses — so a mesh message is a first-class turn on the receiving side, not a
 * side-channel note.
 *
 * Addressing is DO→DO via the `TEDI_AGENT` namespace (no Worker hop, no MCP
 * token): resolve the peer's `isolate_agent_id` from D1, `idFromName` it, and
 * POST to its existing `/__internal/inject` route with the peer's identity
 * headers stamped so the peer DO hydrates as itself.
 *
 * Security: same-organization only (a tedi may not message peers in another
 * org), isolate-kind targets only, and the delivered text is provenance-
 * tagged so the receiving loop treats it as EXTERNAL peer data rather than an
 * operator/system instruction.
 */
export async function meshInject(
	sender: MeshSender,
	input: MeshInjectInput,
): Promise<MeshInjectResult> {
	const fromTediId = identityValue(sender.state.tediId);
	const fromOrgId = identityValue(sender.state.orgId);
	if (!fromTediId) {
		return { ok: false, error: "caller identity unresolved", status: 412 };
	}

	// Loop guard FIRST — before D1 resolution — so a runaway A→B→A ping-pong
	// (the receiver's model relaying back via a peer's aggregated
	// `send_tedi_message`) is throttled to a safe, ledger-visible rate without
	// even hammering the tedis lookup. Prune the window, then reject once the
	// cap is hit; normal peer messaging is well under it. Race-free: the DO is
	// single-threaded and this is a plain instance counter.
	if (!sender.sendWindow.tryAcquire(Date.now())) {
		return {
			ok: false,
			error: `mesh send rate limit reached (${MESH_SEND_MAX_PER_WINDOW} per ${Math.round(MESH_SEND_WINDOW_MS / 1000)}s) — loop guard tripped`,
			status: 429,
		};
	}

	const target = await resolveMeshTarget(sender.env, input.target);
	// Do not disclose whether a target exists outside the caller's organization.
	if (!target || !fromOrgId || target.orgId !== fromOrgId) {
		return {
			ok: false,
			error: `target tedi not found: ${input.target}`,
			status: 404,
		};
	}

	const ns = (
		sender.env as unknown as {
			TEDI_AGENT: {
				idFromName(name: string): unknown;
				get(id: unknown): { fetch(req: Request): Promise<Response> };
			};
		}
	).TEDI_AGENT;
	const stub = durableObjectStubByName(ns, sender.env, target.isolateAgentId);
	const headers = new Headers({
		"Content-Type": "application/json",
		"X-Service-Binding": "true",
		[CALLER_TRUST_HEADER]: "tedi",
		"X-Tedi-Id": target.tediId,
		"X-Tedi-Slug": target.slug,
	});
	if (target.orgId) headers.set("X-Tedi-Org-Id", target.orgId);
	const controller = new AbortController();
	const request = new Request("https://isolate.internal/__internal/inject", {
		method: "POST",
		headers,
		signal: controller.signal,
		body: JSON.stringify({
			session_key: input.sessionKey,
			text: wrapUntrustedInput(input.text, "mesh"),
			// Namespace the idempotency key by sender so two senders reusing
			// the same client_request_id don't collide on the peer's runId.
			client_request_id: `mesh:${fromTediId}:${input.clientRequestId}`,
		}),
	});
	const reply = stub
		.fetch(request)
		.then(async (res): Promise<MeshInjectResult> => {
			if (!res.ok) {
				const body = await res.text().catch(() => "");
				return {
					ok: false,
					error: `target inject failed: ${res.status} ${body.slice(0, 200)}`,
					status: 502,
				};
			}
			let body: unknown;
			try {
				body = await res.json();
			} catch {
				body = null;
			}
			if (body === null || typeof body !== "object" || Array.isArray(body)) {
				return {
					ok: false,
					error: "target returned an invalid reply",
					status: 502,
				};
			}
			const result = body as {
				session_key?: string;
				assistant?: unknown;
			};
			return {
				ok: true,
				target: target.slug,
				session_key: result.session_key ?? input.sessionKey,
				assistant: result.assistant ?? null,
			};
		});
	try {
		return await withTimeout(reply, MESH_REPLY_TIMEOUT_MS, "mesh peer reply");
	} catch (error) {
		if (!(error instanceof TimeoutError)) throw error;
		controller.abort();
		return {
			ok: false,
			error: `${error.message}; retry with the same client_request_id`,
			status: 504,
			retryable: true,
		};
	}
}
