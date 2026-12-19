import { CAPN_ROUTE_PATH, type CapnSessionStub } from "@/capnweb/contract";

export function isCapnSupported(): boolean {
	return typeof WebSocket !== "undefined";
}

/** `https://x.os.tedix.dev` → `wss://x.os.tedix.dev/capn` (same-origin, cookies flow). */
function capnSocketUrl(origin: string): string {
	return `${origin.replace(/\/+$/, "").replace(/^http/, "ws")}${CAPN_ROUTE_PATH}`;
}

/**
 * Production connect: dial the same-origin socket. capnweb's `RpcStub<T>` is a
 * Proxy typed structurally from `T`; naming `T` as the contract-derived
 * `CapnSessionStub` is the whole binding, and it replaces the pilot's
 * `as unknown as` cast to a hand-written mirror.
 */
export async function connectCapnSocket(): Promise<CapnSessionStub> {
	// Lazy import: capnweb enters the bundle only when the flag is on.
	const { newWebSocketRpcSession } = await import("capnweb");
	return newWebSocketRpcSession<CapnSessionStub>(
		capnSocketUrl(window.location.origin),
	);
}

// ---------------------------------------------------------------------------
// Outcome-unknown enqueue
// ---------------------------------------------------------------------------

/**
 * The connection died with an enqueue in flight: the kernel may or may not
 * have accepted it. This is an explicit UNKNOWN — never silently retried.
 * The only safe recovery is a SAME-KEY re-enqueue (the idempotency key IS the
 * run id server-side, so a same-key resend is exactly-once), which is what
 * the chat surface's Retry does because it holds the key across failures.
 */
export class CapnOutcomeUnknownError extends Error {
	readonly outcome = "unknown" as const;
	readonly idempotencyKey: string;

	constructor(idempotencyKey: string, cause: unknown) {
		super(
			"The send outcome is unknown: the connection dropped mid-send. " +
				"Retry re-sends with the same idempotency key, which is safe.",
			{ cause },
		);
		this.name = "CapnOutcomeUnknownError";
		this.idempotencyKey = idempotencyKey;
	}
}

export function isOutcomeUnknown(
	error: unknown,
): error is CapnOutcomeUnknownError {
	return error instanceof CapnOutcomeUnknownError;
}

/**
 * The capability session is not open, so the call never left this client —
 * a KNOWN not-sent, the opposite of `CapnOutcomeUnknownError`. The transport
 * seam surfaces it without retrying through a second mutation transport.
 */
export class CapnNotConnectedError extends Error {
	readonly notSent = true as const;

	constructor() {
		super("The Cap'n Web transport is not connected; the call was not sent.");
		this.name = "CapnNotConnectedError";
	}
}
