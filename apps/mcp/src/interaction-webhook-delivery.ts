import { isRecord } from "@tedix/api-contract/utils/is-record";
import { guardedFetch, SsrfBlockedError, validateUrl } from "@tedix/ssrf-guard";
import { InteractionEventError } from "./mcp-events-errors";

function decodeSecret(secret: unknown): Uint8Array {
	if (
		typeof secret !== "string" ||
		!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)
	)
		throw InteractionEventError.invalidParams("Invalid webhook secret");
	try {
		const bytes = Uint8Array.from(atob(secret.slice(6)), (c) =>
			c.charCodeAt(0),
		);
		if (bytes.length < 24 || bytes.length > 64) throw new Error("length");
		return bytes;
	} catch {
		throw InteractionEventError.invalidParams("Invalid webhook secret");
	}
}

/** Serialize once; sign exactly the bytes sent. Public fetch isolation is also required. */
export async function sendInteractionWebhook(
	url: string,
	secret: string,
	subscriptionId: string,
	eventId: string,
	payload: unknown,
	previousSecret?: string,
): Promise<Response> {
	const body = JSON.stringify(payload);
	if (new TextEncoder().encode(body).length > 256 * 1024)
		throw new Error("Webhook payload exceeds limit");
	const timestamp = Math.floor(Date.now() / 1000).toString();
	const signatures = await Promise.all(
		[...new Set([secret, ...(previousSecret ? [previousSecret] : [])])].map(
			async (signingSecret) => {
				const key = await crypto.subtle.importKey(
					"raw",
					decodeSecret(signingSecret),
					{ name: "HMAC", hash: "SHA-256" },
					false,
					["sign"],
				);
				const mac = new Uint8Array(
					await crypto.subtle.sign(
						"HMAC",
						key,
						new TextEncoder().encode(`${eventId}.${timestamp}.${body}`),
					),
				);
				return `v1,${btoa(String.fromCharCode(...mac))}`;
			},
		),
	);
	return guardedFetch(
		url,
		{
			method: "POST",
			body,
			headers: {
				"Content-Type": "application/json",
				"webhook-id": eventId,
				"webhook-timestamp": timestamp,
				"webhook-signature": signatures.join(" "),
				"X-MCP-Subscription-Id": subscriptionId,
			},
			signal: AbortSignal.timeout(5000),
		},
		{ maxRedirects: 0 },
	);
}

/**
 * Validate an `events/subscribe` webhook delivery block: a public HTTPS URL
 * without credentials or fragment and, when `withSecret`, a `whsec_` secret.
 */
export function webhookDeliveryTarget(
	delivery: unknown,
	withSecret: boolean,
): { url: string; secret: string } {
	if (
		!isRecord(delivery) ||
		delivery.mode !== "webhook" ||
		typeof delivery.url !== "string" ||
		delivery.url.length > 2048
	)
		throw InteractionEventError.invalidParams(
			"HTTPS webhook delivery required",
		);
	let url: URL;
	try {
		url = new URL(delivery.url);
	} catch {
		throw InteractionEventError.invalidParams("Invalid public webhook URL");
	}
	if (url.username || url.password || url.hash || validateUrl(url.toString()))
		throw InteractionEventError.invalidParams("Invalid public webhook URL");
	if (withSecret) decodeSecret(delivery.secret);
	return {
		url: url.toString(),
		secret: withSecret ? (delivery.secret as string) : "",
	};
}

/** Prove the subscriber controls the callback: it must echo a fresh challenge. */
export async function verifyWebhookCallback(
	send: typeof sendInteractionWebhook,
	url: string,
	secret: string,
	subscriptionId: string,
	previousSecret?: string,
): Promise<void> {
	const challenge = crypto.randomUUID();
	let response: Response;
	try {
		response = await send(
			url,
			secret,
			subscriptionId,
			`verify_${crypto.randomUUID()}`,
			{ type: "verification", challenge },
			previousSecret,
		);
	} catch (error) {
		if (isWebhookTimeout(error))
			throw InteractionEventError.callbackFailed("timeout");
		throw InteractionEventError.callbackFailed(
			error instanceof SsrfBlockedError
				? "challenge_failed"
				: "connection_refused",
		);
	}
	if (!response.ok)
		throw InteractionEventError.callbackFailed(
			response.status >= 500 && response.status < 600
				? "http_5xx"
				: response.status >= 400 && response.status < 500
					? "http_4xx"
					: "challenge_failed",
		);
	let reply: unknown;
	try {
		reply = await boundedChallengeReply(response);
	} catch (error) {
		throw InteractionEventError.callbackFailed(
			isWebhookTimeout(error) ? "timeout" : "challenge_failed",
		);
	}
	if (
		!isRecord(reply) ||
		typeof reply.challenge !== "string" ||
		!constantTimeEqual(reply.challenge, challenge)
	)
		throw InteractionEventError.callbackFailed("challenge_failed");
}

function isWebhookTimeout(error: unknown): boolean {
	// The verification fetch uses a timeout signal as its only abort source.
	return (
		isRecord(error) &&
		(error.name === "TimeoutError" || error.name === "AbortError")
	);
}

async function boundedChallengeReply(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing challenge response");
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			length += chunk.value.length;
			if (length > 4096) throw new Error("Challenge response too large");
			chunks.push(chunk.value);
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return JSON.parse(new TextDecoder().decode(bytes));
}

function constantTimeEqual(a: string, b: string): boolean {
	let difference = a.length ^ b.length;
	for (let i = 0; i < b.length; i++)
		difference |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
	return difference === 0;
}
