/**
 * Cap'n Web mount for OS Chat.
 *
 * Route contract (wired by `worker.ts`): `/capn` on a provisioned TENANT host,
 * after tenant resolution, so `hostTenantId` is the host-resolved Descope
 * tenant id — never a caller-supplied header. `worker.ts` owns the host and
 * session refusals; the browser's localStorage key is a per-operator preference
 * and was never a gate.
 *
 * Everything below is a refusal that happens BEFORE a socket exists, in this
 * order — each one is a 4xx, not a 101:
 *
 * 1. WebSocket upgrade only. A non-upgrade request is refused with 426 before
 *    any capnweb code runs. The mount owns its WebSocketPair and uses
 *    `newWebSocketRpcSession` so it can close a revoked idle session. The
 *    session lifecycle (limits, subscriptions, disposal) stays socket-bound.
 *
 * 2. Same-origin `Origin`. capnweb's own docs warn that its Workers entry
 *    accepts cross-origin requests and that the caller must validate `Origin`
 *    unless authorization is IN-BAND. This lane is not in-band: credentials are
 *    lifted from the ambient upgrade request, which is exactly the cookie case
 *    the warning targets. The same-origin policy does not gate WebSocket
 *    handshakes and there is no preflight, so without this check any same-site
 *    origin (`*.tedix.dev` under the DS cookie's `SameSite=Lax` domain) could
 *    open a foreign tenant's socket with the victim's cookies and READ every
 *    frame — the protection `/api/*` gets for free from SOP response blocking.
 *    A missing `Origin` is refused too: browsers always send one on a handshake.
 *
 * 3. Authorization pre-flight. The caller's OWN credentials must complete one
 *    canonical read in the host tenant before the upgrade is granted (the same
 *    shape `handleCollabUpgrade` uses). Unauthenticated, foreign-tenant, and
 *    non-member callers collapse into one 403 so tenant existence does not leak
 *    at the socket layer. The same read repeats while the socket is open;
 *    refusal disposes the session and closes its server socket.
 *
 * Credentials: only the caller's own `Authorization` and `Cookie` headers are
 * captured (same allowlist as the collab upgrade), plus `CF-Connecting-IP` so
 * apps/api's `byCredentialOrIp` limiter still has a key — a cookie-only session
 * with no client IP falls into one shared `"unknown"` bucket across all tenants.
 * Browsers cannot set headers on WebSocket upgrades, so the browser path rides
 * on same-origin cookies; apps/api re-derives every authorization decision from
 * these forwarded credentials plus the host-asserted tenant.
 */

import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { serializeException } from "@tedix/worker-kit/logger";
import { newWebSocketRpcSession } from "capnweb";
import { CAPN_REQUEST_ERROR_NAME } from "./request-error";
import { CapnChatSession, type CapnSessionEnv } from "./session-root";

/**
 * Receiver-side deserialization limits. capnweb's defaults allow a 32 MiB
 * frame, which is accepted and deserialized BEFORE `MAX_MESSAGE_BYTES` (a
 * payload check on `enqueue` alone) can look at it. 256 KiB is an order of
 * magnitude above the largest legitimate call on this surface.
 */
export const CAPN_MAX_WIRE_BYTES = 256 * 1024;
/** Nesting cap; the deepest legitimate argument here is two levels. */
export const CAPN_MAX_DEPTH = 32;

/** Preflight timeout: an upgrade must not hang on a slow authority. */
const AUTHORIZE_TIMEOUT_MS = 5_000;

function refuse(status: number, message: string): Response {
	return new Response(`${message}\n`, {
		status,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

/** Caller-credential allowlist — mirrors worker.ts's collab upgrade. */
/**
 * Credentials forwarded from the handshake: the session cookie ONLY.
 *
 * `Authorization` is deliberately NOT forwarded. This lane is a
 * cookie-authenticated browser transport whose organization is decided by the
 * HOSTNAME, but apps/api resolves an API key or tedi JWT to that credential's
 * OWN organization and never consults `X-Tedix-Tenant-Id`. Forwarding a bearer
 * credential therefore let a caller open a session on any tenant's hostname
 * and run it in their own org — the host-binding invariant silently inverted.
 * Bearer principals have the API and MCP surfaces, which are built for them.
 */
export function buildCredentialHeaders(
	request: Request,
	options: { localDemo?: boolean } = {},
): Record<string, string> {
	const headers: Record<string, string> = {};
	const cookie = request.headers.get("Cookie");
	const clientIp = request.headers.get("CF-Connecting-IP");
	if (cookie) headers.Cookie = cookie;
	// LOCAL-DEMO EXCEPTION to the no-bearer rule above: zero-account local
	// development has no cookie session at all — `worker.ts` injects the
	// deterministic loopback-only bearer (`withLocalDemoAuthorization`), and
	// there is no tenant whose host-binding a bearer could invert. This is the
	// only mode that forwards Authorization.
	if (options.localDemo === true) {
		const authorization = request.headers.get("Authorization");
		if (authorization) headers.Authorization = authorization;
	}
	// Rate-limit key for apps/api's byCredentialOrIp: a service-binding
	// subrequest carries no client IP of its own.
	if (clientIp) headers["CF-Connecting-IP"] = clientIp;
	return headers;
}

/**
 * True when the handshake's `Origin` is this exact origin. Absent, malformed,
 * and foreign origins are all false — a browser always sends `Origin` on a
 * WebSocket handshake, so absence is not a same-origin signal.
 */
export function isSameOriginUpgrade(request: Request): boolean {
	const origin = request.headers.get("Origin");
	if (origin === null || origin === "") return false;
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		return false;
	}
	return parsed.origin === new URL(request.url).origin;
}

/**
 * capnweb aborts a session with these messages when the TRANSPORT ends, then
 * hands the abort reason to `onSendError` once per pending call it rejects.
 * A browser that closes the tab (1001) or disposes its main stub after a
 * snapshot replay (3000) is a normal disconnect, not a server fault.
 */
const PEER_CLOSED = /^Peer closed WebSocket: (\d+)/;
const TRANSPORT_FAILED = "WebSocket connection failed.";

/**
 * Log one redacted session failure with safe, queryable fields: `stage` says
 * where it happened and `errorClass` is the thrown name. Peer disconnects log
 * at info with the close code only; the close reason is peer-supplied text.
 */
function logSessionError(error: Error): void {
	const errorClass = typeof error.name === "string" ? error.name : "Error";
	const message = typeof error.message === "string" ? error.message : "";
	const closed = PEER_CLOSED.exec(message);
	if (closed) {
		console.info({
			message: "capnweb session closed by peer",
			stage: "peer_closed",
			errorClass,
			closeCode: Number(closed[1]),
		});
		return;
	}
	if (message === TRANSPORT_FAILED) {
		console.warn({
			message: "capnweb session transport failed",
			stage: "transport_failed",
			errorClass,
		});
		return;
	}
	console.error({
		message: "capnweb session error",
		stage: "call",
		errorClass,
		exception: serializeException(error),
	});
}

/**
 * Upgrade the request into a Cap'n Web RPC session rooted at a
 * `CapnChatSession` bound to the host tenant and the caller's credentials.
 * Refuses 426 / 403 / 503 before any socket exists.
 */
export async function mountCapnChat(
	request: Request,
	env: CapnSessionEnv,
	hostTenantId: string | null,
	options: { localDemo?: boolean } = {},
): Promise<Response> {
	const localDemo = options.localDemo === true;
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return refuse(426, "Expected a WebSocket upgrade.");
	}
	if (!isSameOriginUpgrade(request)) {
		return refuse(403, "Cross-origin Cap'n Web upgrades are refused.");
	}
	if (!env.API_SERVICE) {
		return refuse(
			503,
			"The Cap'n Web transport is unavailable on this origin.",
		);
	}
	// The HOSTNAME decides the organization for this lane, so a host that
	// resolves to no Descope tenant cannot be bound and must not fall through
	// to the caller's own default org — that would run a session in the
	// caller's organization from a foreign tenant's hostname. Local demo is the
	// one exception: a loopback origin has no Descope tenant by design, and the
	// deterministic local identity resolves its own org.
	if (!hostTenantId && !localDemo) {
		return refuse(403, "You do not have access to this organization.");
	}
	const credentialHeaders = buildCredentialHeaders(request, { localDemo });
	const headers: Record<string, string> = hostTenantId
		? { ...credentialHeaders, "X-Tedix-Tenant-Id": hostTenantId }
		: { ...credentialHeaders };
	const authorize = () =>
		callRpc(
			"kernelRuntime/listConversations",
			{ limit: 1 },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE!),
				headers,
				timeoutMs: AUTHORIZE_TIMEOUT_MS,
			},
		);
	try {
		// The caller's OWN credentials authorize this socket — never a
		// service-binding claim, which would evaluate the call without the
		// user's org context. apps/api proves membership in the asserted tenant.
		await authorize();
	} catch (error) {
		// Unauthenticated, foreign-org, and not-a-member all collapse to one
		// refusal: tenant existence must not leak at the socket layer.
		if (!(error instanceof RpcCallError) || ![401, 403].includes(error.status))
			return refuse(
				503,
				"Organization access is temporarily unavailable. Try again.",
			);
		return refuse(403, "You do not have access to this organization.");
	}
	// Keep the server socket so a revoked idle session can actually be closed.
	const Pair = (
		globalThis as typeof globalThis & {
			WebSocketPair: new () => {
				0: WebSocket & { accept(): void };
				1: WebSocket;
			};
		}
	).WebSocketPair;
	const pair = new Pair();
	const server = pair[0];
	server.accept();
	const session = new CapnChatSession({ env, hostTenantId, credentialHeaders });
	newWebSocketRpcSession(server, session, {
		limits: {
			maxMessageSize: CAPN_MAX_WIRE_BYTES,
			maxDepth: CAPN_MAX_DEPTH,
		},
		// Redaction: capnweb serializes thrown errors verbatim to the peer
		// (message AND stack), which would ship upstream oRPC text and
		// internal binding detail into the browser. Only this root's own
		// contract refusals — cursor/argument validation and the session
		// limits — are the peer's business; everything else collapses to a
		// generic refusal, with the detail kept in this Worker's logs.
		onSendError: (error) => {
			if (error.name === CAPN_REQUEST_ERROR_NAME) return error;
			logSessionError(error);
			return new Error("The connection was interrupted. Please try again.");
		},
	});
	let stopped = false;
	let checking = false;
	const stop = () => {
		stopped = true;
		clearInterval(timer);
		session[Symbol.dispose]();
	};
	const timer = setInterval(async () => {
		if (stopped || checking) return;
		checking = true;
		try {
			await authorize();
		} catch (error) {
			if (
				!stopped &&
				error instanceof RpcCallError &&
				[401, 403].includes(error.status)
			) {
				stop();
				server.close(4003, "Organization access changed; reconnect.");
			}
		} finally {
			checking = false;
		}
	}, 3_000);
	server.addEventListener("close", stop, { once: true });
	server.addEventListener("error", stop, { once: true });
	const responseInit: ResponseInit & { webSocket: WebSocket } = {
		status: 101,
		webSocket: pair[1],
	};
	return new Response(null, responseInit);
}
