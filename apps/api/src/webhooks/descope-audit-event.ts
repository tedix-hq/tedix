import type { DescopeAuditEvent } from "@tedix/api-contract/schemas/descope-webhook";
import { timingSafeEqual } from "@tedix/worker-kit/crypto";
import type { Context } from "hono";
import { safeErrorMetadata } from "../lib/safe-log-metadata";

type DescopeFailureEvent =
	| "descope_audit.signature_verification_failed"
	| "descope_audit.ingestion_failed"
	| "descope_signup.confirmation_failed";

export async function logDescopeFailure(
	event: DescopeFailureEvent,
	error: unknown,
): Promise<void> {
	try {
		console.error(
			JSON.stringify({ event, exception: await safeErrorMetadata(error) }),
		);
	} catch {
		// Diagnostic formatting must not change webhook denial or retry behavior.
		console.error(
			JSON.stringify({ event, exception: { kind: "unavailable" } }),
		);
	}
}

/**
 * Derive resourceType from the Descope action name.
 * Groups actions into logical resource categories for audit filtering.
 */
function deriveResourceType(action: string): string {
	const lower = action.toLowerCase();

	if (
		lower.includes("login") ||
		lower.includes("logout") ||
		lower.includes("otp") ||
		lower.includes("password") ||
		lower.includes("magiclink") ||
		lower.includes("enchantedlink") ||
		lower.includes("saml") ||
		lower.includes("oauth")
	) {
		return "session";
	}
	if (lower.includes("user")) return "user";
	if (lower.includes("role") || lower.includes("permission")) return "role";
	if (lower.includes("tenant")) return "tenant";
	if (lower.includes("accesskey")) return "access_key";
	if (lower.includes("consent")) return "consent";
	if (lower.includes("flow")) return "flow";

	return "unknown";
}

/**
 * Derive actorType from event context.
 * Management key actions are "service", login events are "user".
 */
function deriveActorType(
	event: DescopeAuditEvent,
): "user" | "service" | "anonymous" {
	// If the action relates to management operations and there's no userId context,
	// it's likely a management key (service) action
	const lower = event.action.toLowerCase();

	if (
		lower.includes("accesskey") ||
		lower.includes("role") ||
		lower.includes("permission") ||
		lower.includes("tenant")
	) {
		// Could be management key or admin user — check if actorId looks like a management key
		if (event.actorId && !event.userId) return "service";
	}

	if (event.actorId || event.userId) return "user";

	return "anonymous";
}

/**
 * Convert a Descope action name to a normalized audit action string.
 * E.g., "LoginSucceed" → "descope.login_succeed"
 */
function normalizeAction(action: string): string {
	// Convert PascalCase to snake_case
	const snaked = action
		.replace(/([A-Z])/g, "_$1")
		.toLowerCase()
		.replace(/^_/, ""); // Remove leading underscore

	return `descope.${snaked}`;
}

/**
 * Map a Descope audit event to our audit_events schema fields.
 */
export function mapDescopeEvent(
	event: DescopeAuditEvent,
	organizationId: string,
): {
	organizationId: string;
	actorId: string;
	actorType: "user" | "service" | "anonymous";
	action: string;
	resourceType: string;
	resourceId: string | null;
	metadata: Record<string, unknown> | null;
	ipAddress: string | null;
} {
	const metadata: Record<string, unknown> = {};

	// Preserve all Descope-specific fields in metadata
	if (event.data) metadata.data = event.data;
	if (event.method) metadata.method = event.method;
	if (event.device) metadata.device = event.device;
	if (event.geo) metadata.geo = event.geo;
	if (event.loginIds && event.loginIds.length > 0)
		metadata.loginIds = event.loginIds;
	if (event.tenants && event.tenants.length > 0)
		metadata.tenants = event.tenants;
	if (event.projectId) metadata.projectId = event.projectId;
	if (event.occurred_formatted)
		metadata.occurred_formatted = event.occurred_formatted;

	return {
		organizationId,
		actorId: event.actorId || event.userId || "unknown",
		actorType: deriveActorType(event),
		action: normalizeAction(event.action),
		resourceType: deriveResourceType(event.action),
		resourceId: event.userId || null,
		metadata: Object.keys(metadata).length > 0 ? metadata : null,
		ipAddress: event.remoteAddress || null,
	};
}

/**
 * Verify Descope HMAC-SHA256 signature.
 *
 * Descope signs webhook payloads with HMAC-SHA256 and sends the signature
 * in the `x-descope-webhook-s256` header as a base64-encoded hash.
 */
export async function verifyDescopeSignature(
	signature: string | undefined,
	body: string,
	secret: string,
): Promise<boolean> {
	if (!signature) {
		console.error("[Descope Webhook] Missing x-descope-webhook-s256 header");
		return false;
	}

	try {
		const encoder = new TextEncoder();
		const keyData = encoder.encode(secret);
		const messageData = encoder.encode(body);

		const key = await crypto.subtle.importKey(
			"raw",
			keyData,
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);

		const sig = await crypto.subtle.sign("HMAC", key, messageData);
		const bytes = new Uint8Array(sig);
		let binary = "";
		for (const b of bytes) binary += String.fromCharCode(b);
		const expectedHash = btoa(binary);

		// Timing-safe comparison (both base64-encoded)
		return timingSafeEqual(signature, expectedHash);
	} catch (error) {
		await logDescopeFailure(
			"descope_audit.signature_verification_failed",
			error,
		);
		return false;
	}
}

/**
 * Maximum buffered body accepted before HMAC and JSON parsing. Content-Length
 * permits an early rejection; undeclared bodies are fully read before checking
 * their UTF-8 byte length. This does not bound allocation while reading them.
 */
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/**
 * Read a request signed by a Descope connector. Returns the raw body once its
 * signature is verified, or the refusal to send back.
 */
export async function readSignedDescopeBody(
	c: Context<{ Bindings: CloudflareEnv }>,
): Promise<string | Response> {
	// Content-Length is a cheap early reject; it is also attacker-controlled and
	// absent under chunked encoding, so the byte length of what we actually read
	// is the authority. Both are checked.
	const declaredLength = Number(c.req.header("content-length"));
	if (
		Number.isFinite(declaredLength) &&
		declaredLength > MAX_WEBHOOK_BODY_BYTES
	) {
		console.error(
			`[Descope Webhook] Rejected oversized body: content-length ${declaredLength} > ${MAX_WEBHOOK_BODY_BYTES}`,
		);
		return new Response("Payload Too Large", { status: 413 });
	}
	const rawBody = await c.req.text();
	const actualLength = new TextEncoder().encode(rawBody).byteLength;
	if (actualLength > MAX_WEBHOOK_BODY_BYTES) {
		console.error(
			`[Descope Webhook] Rejected oversized body: ${actualLength} bytes > ${MAX_WEBHOOK_BODY_BYTES}`,
		);
		return new Response("Payload Too Large", { status: 413 });
	}

	const secret = c.env.DESCOPE_WEBHOOK_SECRET;
	if (!secret) {
		console.error(
			"[Descope Webhook] DESCOPE_WEBHOOK_SECRET not configured — rejecting request",
		);
		return new Response("Internal Server Error", { status: 500 });
	}
	const signature = c.req.header("x-descope-webhook-s256");
	if (!(await verifyDescopeSignature(signature, rawBody, secret))) {
		console.error("[Descope Webhook] Invalid HMAC signature");
		return new Response("Unauthorized", { status: 401 });
	}
	return rawBody;
}

/**
 * Deterministic id for an audit event, used as the PK so redelivery collides
 * instead of duplicating.
 *
 * Dedup, NOT a ±5-minute timestamp window: this is an audit sink, where
 * dropping a late-but-genuine batch loses evidence permanently while a
 * duplicate only corrupts the trail. Rationale in docs/engineering/platform/auth.md.
 *
 * Hashes identity-bearing fields only, all inside the HMAC-signed body so they
 * cannot be varied without breaking the signature. `data`/`geo`/`device` are
 * excluded — descriptive, and a cosmetic diff would mint a "new" event.
 */
export async function deterministicAuditEventId(
	organizationId: string,
	event: DescopeAuditEvent,
): Promise<string> {
	const identity = JSON.stringify([
		organizationId,
		event.action,
		event.occurred,
		event.actorId ?? "",
		event.userId ?? "",
		[...(event.tenants ?? [])].sort(),
		event.remoteAddress ?? "",
	]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(identity),
	);
	const hex = [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	// Prefixed so a deterministic row is distinguishable from a random-UUID one
	// when auditing the audit log.
	return `descope-${hex.slice(0, 32)}`;
}
