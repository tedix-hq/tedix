import {
	authorizeInteractionEvent,
	eventAuthorizationError,
	type InteractionEventCredential,
} from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import {
	INTERACTION_EVENT_UUID,
	interactionEventTarget,
} from "./interaction-event-target";
import {
	sendInteractionWebhook,
	verifyWebhookCallback,
	webhookDeliveryTarget,
} from "./interaction-webhook-delivery";
import { InteractionEventError } from "./mcp-events-errors";

const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_SUBSCRIPTIONS = 20;
const MAX_PENDING = 100;
const MAX_DELIVERY_ATTEMPTS = 6;
const KEY_ROTATION_OVERLAP_MS = 5 * 60 * 1000;

type Subscription = InteractionEventCredential & {
	id: string;
	owner: string;
	url: string;
	secret: string;
	previousSecret?: string;
	previousSecretExpiresAt?: number;
	expiresAt: number;
};
type Pending = {
	subscriptionId: string;
	responseId: string;
	respondedAt: string;
	attempts: number;
	nextAt: number;
	expiresAt: number;
	outcome?: "acknowledged" | "failed";
};
export type InteractionReplyPublication = {
	organizationId: string;
	requestId: string;
	responseId: string;
	respondedAt: string;
};
type Dependencies = {
	authorize: typeof authorizeInteractionEvent;
	send: typeof sendInteractionWebhook;
};

/** Stored in the existing subscription DO, sharded by organization + request.
 * No model polling, transcripts, secondary Work queue or automatic approvals.
 */
export class InteractionEventSubscriptions {
	constructor(
		private storage: DurableObjectStorage,
		private env: CloudflareEnv,
		private dependencies: Dependencies = {
			authorize: authorizeInteractionEvent,
			send: sendInteractionWebhook,
		},
	) {}

	async subscribe(input: {
		credential: InteractionEventCredential;
		params: Record<string, unknown>;
		simulateTimeout?: boolean;
	}): Promise<Record<string, unknown>> {
		const { credential, params } = input;
		if (params.name !== INTERACTION_REPLY_EVENT)
			throw InteractionEventError.unknownEvent();
		if (params.cursor != null)
			throw InteractionEventError.invalidParams(
				"This event does not accept a replay cursor",
			);
		const target = interactionEventTarget(params.arguments);
		if (
			target.organizationId !== credential.organizationId ||
			target.requestId !== credential.requestId
		)
			throw InteractionEventError.invalidParams("Interaction filter mismatch");
		const callback = webhookDeliveryTarget(params.delivery, true);
		const url = new URL(callback.url);
		const secret = callback.secret;
		if (
			params.ttlMs != null &&
			(typeof params.ttlMs !== "number" ||
				!Number.isSafeInteger(params.ttlMs) ||
				params.ttlMs < 1000)
		)
			throw InteractionEventError.invalidParams("Invalid subscription TTL");
		let authority: Awaited<ReturnType<typeof authorizeInteractionEvent>>;
		try {
			authority = await this.dependencies.authorize(
				this.env,
				credential,
				input.simulateTimeout,
			);
		} catch (error) {
			throw eventAuthorizationError(
				error,
				"Current human OAuth access to this Interaction is required",
			);
		}
		const expiresAt = Math.min(
			authority.expiresAt,
			Date.now() +
				Math.min((params.ttlMs as number | null) ?? DEFAULT_TTL_MS, MAX_TTL_MS),
		);
		if (expiresAt <= Date.now() + 1000)
			throw new InteractionEventError(
				-32024,
				"Credential expires too soon; reconnect",
			);
		const id = await subscriptionId(
			credential,
			authority.owner,
			url.toString(),
		);
		const previous = await this.storage.get<Subscription>(`sub:${id}`);
		const subscriptions = await this.storage.list<Subscription>({
			prefix: "sub:",
			limit: MAX_SUBSCRIPTIONS + 1,
		});
		for (const [key, sub] of subscriptions)
			if (sub.expiresAt <= Date.now()) await this.storage.delete(key);
		if (
			!previous &&
			[...subscriptions.values()].filter((s) => s.expiresAt > Date.now())
				.length >= MAX_SUBSCRIPTIONS
		)
			throw InteractionEventError.subscriptionLimit();
		// Idempotent renewal does not produce another callback challenge unless
		// the callback/secret changed or the previous lease expired.
		if (
			!previous ||
			previous.secret !== secret ||
			previous.expiresAt <= Date.now()
		) {
			await verifyWebhookCallback(
				this.dependencies.send,
				url.toString(),
				secret,
				id,
				previous && previous.expiresAt > Date.now()
					? previous.secret
					: undefined,
			);
		}
		await this.storage.transaction(async (transaction) => {
			const current = await transaction.list<Subscription>({
				prefix: "sub:",
				limit: MAX_SUBSCRIPTIONS + 1,
			});
			for (const [key, sub] of current)
				if (sub.expiresAt <= Date.now()) {
					await transaction.delete(key);
					current.delete(key);
				}
			if (!current.has(`sub:${id}`) && current.size >= MAX_SUBSCRIPTIONS)
				throw InteractionEventError.subscriptionLimit();
			await transaction.put(`sub:${id}`, {
				...credential,
				id,
				owner: authority.owner,
				url: url.toString(),
				secret,
				...(previous &&
				previous.secret !== secret &&
				previous.expiresAt > Date.now()
					? {
							previousSecret: previous.secret,
							previousSecretExpiresAt: Math.min(
								previous.expiresAt,
								Date.now() + KEY_ROTATION_OVERLAP_MS,
							),
						}
					: previous?.previousSecret &&
						  (previous.previousSecretExpiresAt ?? 0) > Date.now()
						? {
								previousSecret: previous.previousSecret,
								previousSecretExpiresAt: previous.previousSecretExpiresAt,
							}
						: {}),
				expiresAt,
			} satisfies Subscription);
			const saved = await transaction.get<Subscription>(`sub:${id}`);
			await this.schedule(
				Math.min(expiresAt, saved?.previousSecretExpiresAt ?? Infinity),
				transaction,
			);
		});
		return {
			id,
			refreshBefore: new Date(expiresAt).toISOString(),
			cursor: null,
			truncated: false,
		};
	}

	async unsubscribe(input: {
		credential: InteractionEventCredential;
		params: Record<string, unknown>;
		simulateTimeout?: boolean;
	}): Promise<Record<string, unknown>> {
		if (input.params.name !== INTERACTION_REPLY_EVENT)
			throw InteractionEventError.unknownEvent();
		const target = interactionEventTarget(input.params.arguments);
		if (
			target.organizationId !== input.credential.organizationId ||
			target.requestId !== input.credential.requestId
		)
			throw InteractionEventError.invalidParams("Interaction filter mismatch");
		const url = new URL(
			webhookDeliveryTarget(input.params.delivery, false).url,
		);
		let authority: Awaited<ReturnType<typeof authorizeInteractionEvent>>;
		try {
			authority = await this.dependencies.authorize(
				this.env,
				input.credential,
				input.simulateTimeout,
			);
		} catch (error) {
			throw eventAuthorizationError(
				error,
				"Current human OAuth access required",
			);
		}
		const id = await subscriptionId(
			input.credential,
			authority.owner,
			url.toString(),
		);
		const sub = await this.storage.get<Subscription>(`sub:${id}`);
		if (
			sub &&
			(sub.owner !== authority.owner ||
				sub.mcpUrl !== input.credential.mcpUrl ||
				sub.organizationId !== input.credential.organizationId ||
				sub.requestId !== input.credential.requestId)
		)
			throw new InteractionEventError(
				-32024,
				"Subscription belongs to another caller or resource",
			);
		await this.storage.delete(`sub:${id}`);
		return {};
	}

	async publish(event: InteractionReplyPublication): Promise<number> {
		if (
			![event.organizationId, event.requestId, event.responseId].every((id) =>
				INTERACTION_EVENT_UUID.test(id),
			) ||
			!Number.isFinite(Date.parse(event.respondedAt))
		)
			throw InteractionEventError.invalidParams(
				"Invalid saved response receipt",
			);
		const accepted = await this.storage.transaction(async (transaction) => {
			const subscriptions = await transaction.list<Subscription>({
				prefix: "sub:",
				limit: MAX_SUBSCRIPTIONS + 1,
			});
			const pending = await transaction.list<Pending>({
				prefix: "reply:",
				limit: MAX_PENDING + 1,
			});
			const additions = [...subscriptions.values()].filter(
				(sub) =>
					sub.expiresAt > Date.now() &&
					sub.organizationId === event.organizationId &&
					sub.requestId === event.requestId &&
					!pending.has(`reply:${sub.id}:${event.responseId}`),
			);
			if (pending.size + additions.length > MAX_PENDING)
				throw new Error("Delivery capacity reached");
			for (const sub of additions)
				await transaction.put(`reply:${sub.id}:${event.responseId}`, {
					subscriptionId: sub.id,
					responseId: event.responseId,
					respondedAt: event.respondedAt,
					attempts: 0,
					nextAt: Date.now(),
					expiresAt: sub.expiresAt,
				} satisfies Pending);
			if (additions.length) await this.schedule(Date.now(), transaction);
			return additions.length;
		});
		return accepted;
	}

	async alarm(): Promise<void> {
		const now = Date.now();
		const subscriptions = await this.storage.list<Subscription>({
			prefix: "sub:",
			limit: MAX_SUBSCRIPTIONS + 1,
		});
		for (const [key, sub] of subscriptions) {
			if (sub.expiresAt <= now) await this.storage.delete(key);
			else if (
				sub.previousSecret &&
				(sub.previousSecretExpiresAt ?? 0) <= now
			) {
				delete sub.previousSecret;
				delete sub.previousSecretExpiresAt;
				await this.storage.put(key, sub);
			}
		}
		const pending = await this.storage.list<Pending>({
			prefix: "reply:",
			limit: MAX_PENDING + 1,
		});
		for (const [key, reply] of pending) {
			const sub = subscriptions.get(`sub:${reply.subscriptionId}`);
			if (!sub || sub.expiresAt <= now || reply.expiresAt <= now) {
				await this.storage.delete(key);
				continue;
			}
			if (reply.outcome) continue;
			if (reply.nextAt > now) continue;
			try {
				const current = await this.dependencies.authorize(this.env, sub);
				if (current.owner !== sub.owner || current.expiresAt <= Date.now())
					throw new Error("revoked");
			} catch {
				// Fail closed; unknown access is not permission to disclose an event.
				reply.attempts++;
				if (reply.attempts >= MAX_DELIVERY_ATTEMPTS) {
					reply.outcome = "failed";
					console.warn("[MCP events] reply authorization unavailable", {
						event: "interaction_response.authorization_unavailable",
						attempts: reply.attempts,
					});
				} else
					reply.nextAt =
						Date.now() + Math.min(1000 * 2 ** reply.attempts, 60_000);
				await this.storage.put(key, reply);
				continue;
			}
			let status = 0;
			try {
				const response = await this.dependencies.send(
					sub.url,
					sub.secret,
					sub.id,
					`evt_${reply.responseId}`,
					{
						eventId: `evt_${reply.responseId}`,
						name: INTERACTION_REPLY_EVENT,
						timestamp: reply.respondedAt,
						data: {
							organization_id: sub.organizationId,
							request_id: sub.requestId,
							response_id: reply.responseId,
						},
						cursor: null,
					},
					(sub.previousSecretExpiresAt ?? 0) > Date.now()
						? sub.previousSecret
						: undefined,
				);
				status = response.status;
				await response.body?.cancel();
			} catch {
				/* bounded retry, never log callback URL or credentials */
			}
			reply.attempts++;
			if (
				(status >= 200 && status < 300) ||
				status === 410 ||
				status === 413 ||
				reply.attempts >= MAX_DELIVERY_ATTEMPTS
			) {
				// Retain dedupe receipt until lease expiry. A 2xx is callback ACK,
				// not proof that the originating chat processed or finished work.
				reply.outcome =
					status >= 200 && status < 300 ? "acknowledged" : "failed";
				if (reply.outcome === "failed")
					console.warn("[MCP events] reply callback delivery failed", {
						event: "interaction_response.delivery_failed",
						status,
						attempts: reply.attempts,
					});
			} else {
				reply.nextAt =
					Date.now() + Math.min(1000 * 2 ** reply.attempts, 60_000);
			}
			await this.storage.put(key, reply);
		}
		// A publication can arrive while a callback is in flight. Compute the
		// next alarm from current rows atomically so a fresh delivery is not delayed.
		await this.storage.transaction(async (transaction) => {
			const subs = await transaction.list<Subscription>({
				prefix: "sub:",
				limit: MAX_SUBSCRIPTIONS + 1,
			});
			const replies = await transaction.list<Pending>({
				prefix: "reply:",
				limit: MAX_PENDING + 1,
			});
			const next = Math.min(
				...[...subs.values()].flatMap((s) => [
					s.expiresAt,
					...(s.previousSecretExpiresAt ? [s.previousSecretExpiresAt] : []),
				]),
				...[...replies.values()].map((r) =>
					r.outcome ? r.expiresAt : r.nextAt,
				),
			);
			if (Number.isFinite(next))
				await transaction.setAlarm(Math.max(Date.now() + 1, next));
			else await transaction.deleteAlarm();
		});
	}

	private async schedule(
		at: number,
		storage: Pick<DurableObjectStorage, "getAlarm" | "setAlarm">,
	): Promise<void> {
		const current = await storage.getAlarm();
		if (current === null || current > at)
			await storage.setAlarm(Math.max(Date.now() + 1, at));
	}
}

async function subscriptionId(
	credential: InteractionEventCredential,
	owner: string,
	url: string,
): Promise<string> {
	return `sub_${credential.organizationId}_${credential.requestId}_${await digest(JSON.stringify([owner, credential.mcpUrl, credential.organizationId, credential.requestId, url, INTERACTION_REPLY_EVENT]))}`;
}

async function digest(value: string): Promise<string> {
	return Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
		),
		(b) => b.toString(16).padStart(2, "0"),
	).join("");
}
