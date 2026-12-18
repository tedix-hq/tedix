import { isRecord } from "@tedix/api-contract/utils/is-record";
import { updateProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { ProviderEventChannelRow } from "@tedix/db/schema/provider-events";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../../rpc/orpc";
import {
	ingestBatch,
	MAX_EVENTS_PER_BATCH,
	type McpEventIngestOutcome,
} from "./event-ingest";
import {
	assertEventOffered,
	callUpstream,
	resolveMcpEventsUpstream,
} from "./mcp-events-upstream";
import {
	callbackTokenHash,
	constantEqual,
	mcpEventSettings,
	type ProviderAdapter,
	type Subscription,
} from "./types";

/** Renew a webhook subscription this long before its upstream refreshBefore. */
export const MCP_EVENTS_RENEW_BEFORE_MS = 15 * 60_000;
/** Standard Webhooks timestamp tolerance. */
const MCP_EVENTS_WEBHOOK_TOLERANCE_S = 5 * 60;

export function mcpEventsAdapter(
	context: BaseContext,
	subscription: Subscription,
): ProviderAdapter {
	return {
		async validateResource(token, row) {
			await assertEventOffered(
				await resolveMcpEventsUpstream(context, row, token),
				row,
			);
		},
		async register(token, row, _channelId, secret, callback) {
			const upstream = await resolveMcpEventsUpstream(context, row, token);
			const { result, protocolVersion } = await callUpstream(
				upstream,
				"events/subscribe",
				{
					name: row.resourceKey,
					arguments: mcpEventSettings(row).args,
					delivery: { mode: "webhook", url: callback, secret },
				},
			);
			if (typeof result.id !== "string" || !result.id || result.id.length > 512)
				throw new Error(
					"Upstream events/subscribe returned no subscription id",
				);
			if (
				typeof result.refreshBefore !== "string" ||
				!Number.isFinite(Date.parse(result.refreshBefore))
			)
				throw new Error(
					"Upstream events/subscribe returned no valid refreshBefore",
				);
			return {
				providerChannelId: result.id,
				resourceId: null,
				expiresAt: new Date(result.refreshBefore).toISOString(),
				mcpProtocolVersion: protocolVersion,
			};
		},
		// The shared stop signature carries only the channel id, so the adapter
		// is bound to its subscription row for the upstream lookup.
		async stop(token, providerChannelId) {
			const upstream = await resolveMcpEventsUpstream(
				context,
				subscription,
				token,
			);
			await callUpstream(upstream, "events/unsubscribe", {
				id: providerChannelId,
			});
		},
	};
}

/** A whsec_ secret Tedix hands the upstream for Standard Webhooks signing. */
export function generateWebhookSecret() {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `whsec_${btoa(String.fromCharCode(...bytes))}`;
}

/** Standard Webhooks v1 signature over `${id}.${timestamp}.${body}`. */
export async function verifyStandardWebhook(input: {
	secret: string;
	id: string;
	timestamp: string;
	body: string;
	signature: string;
	nowSeconds?: number;
}) {
	if (!/^\d{1,12}$/.test(input.timestamp) || !input.id || input.id.length > 512)
		return false;
	const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
	if (Math.abs(now - Number(input.timestamp)) > MCP_EVENTS_WEBHOOK_TOLERANCE_S)
		return false;
	if (!input.secret.startsWith("whsec_")) return false;
	let key: CryptoKey;
	try {
		key = await crypto.subtle.importKey(
			"raw",
			Uint8Array.from(atob(input.secret.slice(6)), (c) => c.charCodeAt(0)),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
	} catch {
		return false;
	}
	const mac = new Uint8Array(
		await crypto.subtle.sign(
			"HMAC",
			key,
			new TextEncoder().encode(`${input.id}.${input.timestamp}.${input.body}`),
		),
	);
	const expected = btoa(String.fromCharCode(...mac));
	return input.signature
		.split(" ")
		.some(
			(entry) =>
				entry.startsWith("v1,") && constantEqual(entry.slice(3), expected),
		);
}

/**
 * Verified webhook receipt. The caller has matched the channel to an enabled
 * mcp_events subscription; this proves the upstream holds the channel's
 * signing secret within the timestamp window before anything is persisted.
 */
export async function receiveMcpEventWebhook(
	context: BaseContext,
	row: Subscription,
	channel: ProviderEventChannelRow,
	request: { headers: Headers; body: string },
): Promise<{
	status: number;
	counts?: Record<McpEventIngestOutcome, number>;
	challenge?: string;
}> {
	if (channel.status === "stopped" || !channel.signingSecretCiphertext)
		return { status: 404 };
	const { decryptSecret } = await import("@tedix/db/utils/secrets-encryption");
	let secret: string;
	try {
		secret = await decryptSecret(
			context.env.SECRETS_MASTER_KEY,
			row.organizationId,
			channel.signingSecretCiphertext,
		);
	} catch (error) {
		console.warn("mcp_event_webhook_secret_decrypt_failed", {
			subscriptionId: row.id,
			channelId: channel.id,
			exception: safeExceptionTopology(error),
		});
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{ lastError: "Could not decrypt the MCP webhook signing secret" },
		);
		return { status: 410 };
	}
	if (!constantEqual(await callbackTokenHash(secret), channel.tokenHash))
		return { status: 403 };
	const webhookId = request.headers.get("webhook-id") ?? "";
	if (
		!(await verifyStandardWebhook({
			secret,
			id: webhookId,
			timestamp: request.headers.get("webhook-timestamp") ?? "",
			body: request.body,
			signature: request.headers.get("webhook-signature") ?? "",
		}))
	)
		return { status: 403 };
	const upstreamId = request.headers.get("X-MCP-Subscription-Id");
	if (
		upstreamId &&
		channel.providerChannelId &&
		upstreamId !== channel.providerChannelId
	)
		return { status: 403 };
	let payload: unknown;
	try {
		payload = JSON.parse(request.body);
	} catch {
		return { status: 400 };
	}
	if (isRecord(payload) && payload.type === "verification") {
		// Before subscribe returns an ID, the pending callback is bound by its
		// unique channel URL and signing key. Once stored, the ID must match.
		if (
			!upstreamId ||
			(!channel.providerChannelId && channel.status !== "pending")
		)
			return { status: 403 };
		const { challenge } = payload;
		if (
			typeof challenge !== "string" ||
			!challenge.length ||
			challenge.length > 4096
		)
			return { status: 400 };
		return { status: 200, challenge };
	}
	const occurrences =
		isRecord(payload) && Array.isArray(payload.events)
			? payload.events
			: isRecord(payload) &&
				  (payload.eventId !== undefined || payload.data !== undefined)
				? [payload]
				: [];
	if (occurrences.length > MAX_EVENTS_PER_BATCH) return { status: 413 };
	// A signed body without occurrences (a delivery check) is acknowledged only.
	if (!occurrences.length) return { status: 204 };
	return {
		status: 202,
		counts: await ingestBatch(context, row, occurrences, webhookId),
	};
}
