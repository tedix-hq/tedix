export const GATEWAY_BROWSER_TOKEN_TYPE = "tedix.gateway.browser";
export const GATEWAY_BROWSER_TOKEN_ISSUER = "tedix:os";
export const GATEWAY_BROWSER_TOKEN_AUDIENCE = "tedix:tedi-gateway";
export const GATEWAY_BROWSER_TOKEN_SCOPE = "gateway:ws";

/**
 * A compact host-owned reference carried inside an embedded-session token.
 * It labels a conversation for the host product; it never grants Tedix or
 * host-tool authority by itself.
 */
export interface HostConversationContext {
	kind: string;
	reference: string;
	label?: string;
}

/** `os` is the first-party console; every embedded host is `host`. */
export const EMBEDDED_SESSION_SURFACES = ["os", "host"] as const;
export type EmbeddedSessionSurface = (typeof EMBEDDED_SESSION_SURFACES)[number];

export class GatewayBrowserTokenError extends Error {
	constructor(
		message: string,
		public readonly code: string,
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "GatewayBrowserTokenError";
	}
}

export function signingKey(secret: string): Uint8Array {
	if (!secret) {
		throw new GatewayBrowserTokenError(
			"Gateway browser token secret is required",
			"MISSING_SECRET",
		);
	}
	return new TextEncoder().encode(secret);
}

/**
 * A canonical `provider/model-id` ref, shape-checked only.
 *
 * WHAT the ref may be is decided from D1 config against the model-catalog
 * projection when the session is minted; signing it here is what stops a
 * browser from substituting one. This guard exists so a malformed claim cannot
 * reach the runtime, not to re-decide policy.
 */
export function readModelRef(value: unknown): string | undefined {
	return typeof value === "string" &&
		/^[a-z0-9-]+\/[\w./@-]{1,120}$/i.test(value)
		? value
		: undefined;
}

/** A positive integer turn ceiling; anything else reads as "not configured". */
export function readTurnLimit(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0
		? value
		: undefined;
}
