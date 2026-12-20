import { getInternalApiClient } from "@tedix/api-client/internal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	authorizeSubscriber,
	authorizeWebhookDelivery,
	eventName,
	openCredential,
	sealCredential,
	type SealedCredential,
	subscriptionIdFor,
} from "./event-webhook-auth";
import {
	authorizeEventCaller,
	EventAccessDeniedError,
	type EventCallerCredential,
} from "./interaction-event-auth";
import {
	sendInteractionWebhook,
	verifyWebhookCallback,
	webhookDeliveryTarget,
} from "./interaction-webhook-delivery";
import { createMcpLogger } from "./log";
import { InteractionEventError } from "./mcp-events-errors";
import { assertEventCursor, eventArguments } from "./work-event-arguments";
import { isPollableEvent } from "./work-event-definitions";
import { readEventFeed } from "./work-events";

export { sealCredential } from "./event-webhook-auth";

/**
 * SEP-3415 webhook delivery for the ledger events (`work.item.state_changed`,
 * `work.item.created`, `work.item.assigned`, `work.item.closed`,
 * `work.approval.requested`, `skill.run.failed` and the other poll feeds).
 *
 * A subscription is a D1 lease (through the API) holding the feed position and
 * a sealed copy of the subscriber's bearer and callback secret. The API cron
 * asks this Worker to deliver every two minutes. Each pass revalidates the
 * bearer, live consent, organization selection, read scope and the app's
 * `mcpConfig.eventWebhooks` opt-in, reads the organization's own feed after
 * the stored cursor and POSTs each event signed like
 * `work.interaction.responded`. Delivery is at-least-once: the cursor moves
 * only after every event of a page was acknowledged, and `webhook-id` is the
 * stable event id for dedupe. Failures back off; after
 * {@link MAX_CONSECUTIVE_FAILURES} the lease turns unhealthy and stops until
 * the subscriber subscribes again. A definite access loss (token rejected,
 * consent, membership or grant revoked, scope or organization removed, app
 * opt-in turned off) turns the lease unhealthy on the first pass.
 */

const log = createMcpLogger("mcp.events.webhook");

export const MAX_CONSECUTIVE_FAILURES = 6;
/** Per-subscription storm guard: events delivered per rolling hour. */
export const MAX_EVENTS_PER_HOUR = 300;
const EVENTS_PER_PASS = 25;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_TTL_MS = HOUR_MS;
const MAX_TTL_MS = 24 * HOUR_MS;
const BASE_BACKOFF_MS = 2 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const CLAIM_LIMIT = 25;
const CLAIM_ROUNDS = 4;
const PARALLEL_DELIVERIES = 5;

type ApiClient = ReturnType<typeof getInternalApiClient>;
type EventsApi = Pick<ApiClient["mcpEvents"], keyof ApiClient["mcpEvents"]>;

export type EventWebhookDependencies = {
	authorize: typeof authorizeEventCaller;
	send: typeof sendInteractionWebhook;
	now: () => number;
};

const defaultDependencies: EventWebhookDependencies = {
	authorize: authorizeEventCaller,
	send: sendInteractionWebhook,
	now: () => Date.now(),
};

// ---------------------------------------------------------------------------
// events/subscribe and events/unsubscribe
// ---------------------------------------------------------------------------

function isWebhookStorageDenied(error: unknown): boolean {
	return (
		isRecord(error) &&
		(error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")
	);
}

/**
 * Create or renew one webhook lease. Renewal is the same call before
 * `refreshBefore`; it keeps the delivered position of a healthy lease.
 */
export async function subscribeEventWebhook(
	env: CloudflareEnv,
	caller: Omit<EventCallerCredential, "organizationId">,
	params: Record<string, unknown>,
	dependencies: EventWebhookDependencies = defaultDependencies,
): Promise<Record<string, unknown>> {
	const name = eventName(params);
	const args = eventArguments(name, params.arguments);
	const { url, secret } = webhookDeliveryTarget(params.delivery, true);
	const requested = params.cursor ?? null;
	if (requested !== null && typeof requested !== "string")
		throw InteractionEventError.invalidParams("Invalid cursor");
	if (requested !== null) assertEventCursor(name, requested);
	const ttlMs = params.ttlMs ?? DEFAULT_TTL_MS;
	if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1000)
		throw InteractionEventError.invalidParams("Invalid subscription TTL");
	const authority = await authorizeSubscriber(
		env,
		caller,
		name,
		args.organization_id,
		dependencies,
		true,
	);
	const now = dependencies.now();
	const expiresAt = Math.min(
		authority.expiresAt,
		now + Math.min(ttlMs, MAX_TTL_MS),
	);
	if (expiresAt <= now + 1000)
		throw new InteractionEventError(
			-32024,
			"Credential expires too soon; reconnect",
		);
	const id = await subscriptionIdFor(authority.owner, caller, name, args, url);
	await verifyWebhookCallback(dependencies.send, url, secret, id);
	const events = authority.client.mcpEvents as EventsApi;
	const cursor =
		requested ??
		(await readEventFeed(authority.client, name, args, null, 1)).cursor;
	const sealedCredential = await sealCredential(
		env,
		{ id, organizationId: args.organization_id },
		{ authorization: caller.authorization, secret },
	);
	let stored: { cursor: string; expiresAt: string };
	try {
		stored = await events.upsertWebhookSubscription({
			id,
			eventName: name,
			arguments: args,
			mcpUrl: caller.mcpUrl,
			callbackUrl: url,
			sealedCredential,
			cursor,
			keepCursor: requested === null,
			expiresAt: new Date(expiresAt).toISOString(),
		});
	} catch (error) {
		if (isRecord(error) && error.code === "TOO_MANY_REQUESTS")
			throw InteractionEventError.subscriptionLimit();
		if (isWebhookStorageDenied(error))
			throw InteractionEventError.forbidden("Forbidden");
		throw new InteractionEventError(-32603, "Event subscription unavailable");
	}
	return {
		id,
		refreshBefore: new Date(expiresAt).toISOString(),
		cursor: stored.cursor,
		truncated: false,
	};
}

export async function unsubscribeEventWebhook(
	env: CloudflareEnv,
	caller: Omit<EventCallerCredential, "organizationId">,
	params: Record<string, unknown>,
	dependencies: EventWebhookDependencies = defaultDependencies,
): Promise<Record<string, unknown>> {
	const name = eventName(params);
	const args = eventArguments(name, params.arguments);
	const { url } = webhookDeliveryTarget(params.delivery, false);
	// Unsubscribing never needs the delivery opt-in: turning webhooks off for
	// an app must not strand a subscriber that wants to clean up.
	const authority = await authorizeSubscriber(
		env,
		caller,
		name,
		args.organization_id,
		dependencies,
		false,
	);
	const id = await subscriptionIdFor(authority.owner, caller, name, args, url);
	try {
		await (authority.client.mcpEvents as EventsApi).deleteWebhookSubscription({
			id,
		});
	} catch (error) {
		if (isWebhookStorageDenied(error))
			throw InteractionEventError.forbidden("Forbidden");
		throw new InteractionEventError(-32603, "Event subscription unavailable");
	}
	return {};
}

// ---------------------------------------------------------------------------
// Delivery pass (driven by the API's two-minute cron over the service binding)
// ---------------------------------------------------------------------------

type ClaimedSubscription = Awaited<
	ReturnType<EventsApi["claimDueWebhookSubscriptions"]>
>["subscriptions"][number];

type DeliveryOutcome =
	| "delivered"
	| "idle"
	| "failed"
	| "unhealthy"
	| "rate_limited"
	| "skipped";

async function deliverSubscription(
	env: CloudflareEnv,
	service: Pick<EventsApi, "recordWebhookDelivery">,
	sub: ClaimedSubscription,
	dependencies: EventWebhookDependencies,
): Promise<DeliveryOutcome> {
	const now = dependencies.now();
	if (Date.parse(sub.expiresAt) <= now) return "skipped";
	const iso = (ms: number) => new Date(ms).toISOString();
	let windowStart = sub.rateWindowStartedAt
		? Date.parse(sub.rateWindowStartedAt)
		: Number.NaN;
	let windowCount = sub.rateWindowCount;
	if (!Number.isFinite(windowStart) || now - windowStart >= HOUR_MS) {
		windowStart = now;
		windowCount = 0;
	}
	const record = async (
		outcome: DeliveryOutcome,
		fields: {
			cursor?: string;
			failures: number;
			nextAttemptAt: number;
			delivered?: boolean;
			lastStatus?: number | null;
		},
	): Promise<DeliveryOutcome> => {
		const { recorded } = await service.recordWebhookDelivery({
			id: sub.id,
			claimToken: sub.claimToken,
			organizationId: sub.organizationId,
			cursor: fields.cursor ?? sub.cursor,
			status: outcome === "unhealthy" ? "unhealthy" : "active",
			consecutiveFailures: fields.failures,
			nextAttemptAt: iso(fields.nextAttemptAt),
			rateWindowStartedAt: iso(windowStart),
			rateWindowCount: windowCount,
			lastDeliveredAt: fields.delivered ? iso(now) : null,
			lastStatus: fields.lastStatus ?? null,
		});
		return recorded ? outcome : "skipped";
	};
	const fail = (status: number | null, permanent = false) => {
		const failures = sub.consecutiveFailures + 1;
		if (permanent || failures >= MAX_CONSECUTIVE_FAILURES) {
			log.warn("Webhook subscription unhealthy", {
				event: "mcp_event_webhook.unhealthy",
				outcome: "unavailable",
				eventName: sub.eventName,
				...(status !== null && { status }),
				consecutiveFailures: failures,
			});
			return record("unhealthy", {
				failures,
				nextAttemptAt: now,
				lastStatus: status,
			});
		}
		return record("failed", {
			failures,
			nextAttemptAt:
				now + Math.min(BASE_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS),
			lastStatus: status,
		});
	};

	const remaining = MAX_EVENTS_PER_HOUR - windowCount;
	if (remaining <= 0)
		return record("rate_limited", {
			failures: sub.consecutiveFailures,
			nextAttemptAt: windowStart + HOUR_MS,
		});

	let credential: SealedCredential;
	try {
		credential = await openCredential(env, sub, sub.sealedCredential);
	} catch {
		// Unreadable after a key rotation: only a new subscribe can repair it.
		return fail(null, true);
	}
	if (!isPollableEvent(sub.eventName)) return fail(null, true);
	const name = sub.eventName;
	let client: Awaited<ReturnType<typeof authorizeEventCaller>>["client"];
	try {
		client = await authorizeWebhookDelivery(
			env,
			sub,
			credential,
			name,
			now,
			dependencies,
		);
	} catch (error) {
		// Fail closed: unknown access is never permission to disclose an event.
		// Revoked consent, membership or grant ends the lease now; an
		// unreachable check backs off and retries.
		return fail(null, error instanceof EventAccessDeniedError);
	}

	let page: Awaited<ReturnType<typeof readEventFeed>>;
	try {
		page = await readEventFeed(
			client,
			name,
			sub.arguments,
			sub.cursor,
			Math.min(remaining, EVENTS_PER_PASS),
		);
	} catch (error) {
		// The API refused the feed: the subscriber lost access to this event.
		return fail(
			null,
			error instanceof InteractionEventError && error.code === -32024,
		);
	}
	// Defense in depth: the feed is organization-bound, and so is the lease.
	const events = page.events.filter(
		(event) => event.data.organization_id === sub.organizationId,
	);
	let lastStatus: number | null = null;
	for (const event of events) {
		let status = 0;
		try {
			const response = await dependencies.send(
				sub.callbackUrl,
				credential.secret,
				sub.id,
				event.eventId,
				{
					eventId: event.eventId,
					name,
					timestamp: event.timestamp,
					data: event.data,
					cursor: page.cursor,
				},
			);
			status = response.status;
			await response.body?.cancel();
		} catch {
			/* bounded retry; never log the callback URL or credentials */
		}
		lastStatus = status;
		// 410 Gone: the receiver retired this endpoint.
		if (status === 410) return fail(status, true);
		if (status < 200 || status >= 300) return fail(status);
		windowCount++;
	}
	return record(events.length ? "delivered" : "idle", {
		cursor: page.cursor,
		failures: 0,
		nextAttemptAt: now,
		delivered: events.length > 0,
		lastStatus,
	});
}

export type DeliveryPassResult = Record<DeliveryOutcome, number> & {
	claimed: number;
};

/** One bounded delivery pass across every organization's due leases. */
export async function deliverDueEventWebhooks(
	env: CloudflareEnv,
	options: {
		service?: Pick<
			EventsApi,
			"claimDueWebhookSubscriptions" | "recordWebhookDelivery"
		>;
		dependencies?: EventWebhookDependencies;
	} = {},
): Promise<DeliveryPassResult> {
	const service =
		options.service ?? (getInternalApiClient(env).mcpEvents as EventsApi);
	const dependencies = options.dependencies ?? defaultDependencies;
	const result: DeliveryPassResult = {
		claimed: 0,
		delivered: 0,
		idle: 0,
		failed: 0,
		unhealthy: 0,
		rate_limited: 0,
		skipped: 0,
	};
	for (let round = 0; round < CLAIM_ROUNDS; round++) {
		const { subscriptions } = await service.claimDueWebhookSubscriptions({
			limit: CLAIM_LIMIT,
			leaseMs: 110_000,
		});
		result.claimed += subscriptions.length;
		for (let i = 0; i < subscriptions.length; i += PARALLEL_DELIVERIES) {
			const outcomes = await Promise.all(
				subscriptions
					.slice(i, i + PARALLEL_DELIVERIES)
					.map((sub) =>
						deliverSubscription(env, service, sub, dependencies).catch(
							() => "skipped" as const,
						),
					),
			);
			for (const outcome of outcomes) result[outcome]++;
		}
		if (subscriptions.length < CLAIM_LIMIT) break;
	}
	return result;
}
