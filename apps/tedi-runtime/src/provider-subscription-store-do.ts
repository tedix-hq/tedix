/**
 * DO-local store for one tedi's provider event subscription state.
 *
 * Wave 3C3 pilots `provider_event_subscriptions`, `provider_event_channels`
 * and `provider_event_deliveries` rows in the owning tedi's Durable Object
 * SQLite, one store per organization and tedi. This module is the store only:
 * the D1 rows stay the source until a separate guarded migration copies and
 * verifies them, and nothing here routes traffic.
 *
 * Core keeps only a bounded ingress lookup (`ProviderIngressRoute`): the
 * channel id from the callback URL names the organization, tedi, subscription
 * and callback token hash. A provider call is checked against that lookup
 * first (`verifyIngressRoute`), then handed to the owner store, which holds the
 * private state: signing secret ciphertext, wake budget, cursor, credentials
 * scope and delegation ids.
 *
 * What it keeps intact:
 * - Delivery dedupe. A delivery id is derived from organization, subscription
 *   and event key exactly as the D1 path does, so an event replayed through the
 *   old ingress and the owner store is accepted once. A delivery that was sent
 *   or discarded is never made pending again.
 * - Revocation. A disabled or expired subscription refuses new events and
 *   discards what is still pending, before anything else is read.
 *
 * Checks on every call: wrong organization, wrong tedi, stale or expired
 * entitlement epoch.
 */

import type { DoSqlRunner } from "./brain-bridge-do";

export type ProviderSubscriptionDenial =
	| "wrong_tedi"
	| "wrong_organization"
	| "stale_entitlement"
	| "expired_entitlement"
	| "operation_conflict"
	| "row_conflict"
	| "unknown_channel"
	| "subscription_revoked"
	| "invalid_token";

export class ProviderSubscriptionDeniedError extends Error {
	constructor(readonly code: ProviderSubscriptionDenial) {
		super(`Provider subscription access denied: ${code}`);
		this.name = "ProviderSubscriptionDeniedError";
	}
}

export interface ProviderSubscriptionAccess {
	orgId: string;
	tediId: string;
	entitlementEpoch: number;
	entitlementExpiresAt: number;
}

/** What core keeps to route a provider call to its owner. Nothing private. */
export interface ProviderIngressRoute {
	channelId: string;
	organizationId: string;
	tediId: string;
	subscriptionId: string;
	adapter: string;
	/** SHA-256 hex of the callback token the provider echoes back. */
	tokenHash: string;
	status: "pending" | "active" | "stopped";
	expiresAt: string;
}

export interface ProviderSubscriptionRecord {
	id: string;
	organizationId: string;
	tediId: string;
	adapter: string;
	status: "registering" | "active" | "error" | "disabled";
	/** Epoch ms or ISO; null while a subscription has no provider expiry. */
	expiresAt: string | null;
	/** The remaining private row, kept verbatim. */
	state: Record<string, unknown>;
}

export interface ProviderChannelRecord {
	id: string;
	subscriptionId: string;
	organizationId: string;
	status: "pending" | "active" | "stopped";
	expiresAt: string;
	state: Record<string, unknown>;
}

export interface ProviderDelivery {
	id: string;
	subscriptionId: string;
	payload: unknown;
	attempts: number;
}

async function sha256Hex(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return [...new Uint8Array(bytes)]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
}

function constantEqual(a: string, b: string): boolean {
	let mismatch = a.length ^ b.length;
	for (let i = 0; i < Math.max(a.length, b.length); i++)
		mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	return mismatch === 0;
}

/**
 * The core half of ingress: the channel is known, live and the token matches.
 * Returns the owner coordinates; nothing else about the subscription.
 */
export async function verifyIngressRoute(
	route: ProviderIngressRoute | undefined,
	token: string,
	now = Date.now(),
): Promise<{ orgId: string; tediId: string; subscriptionId: string }> {
	if (
		!route ||
		route.status === "stopped" ||
		Date.parse(route.expiresAt) <= now
	)
		throw new ProviderSubscriptionDeniedError("unknown_channel");
	if (!constantEqual(await sha256Hex(token), route.tokenHash))
		throw new ProviderSubscriptionDeniedError("invalid_token");
	return {
		orgId: route.organizationId,
		tediId: route.tediId,
		subscriptionId: route.subscriptionId,
	};
}

/** Same derivation as the D1 path: one id per organization, subscription and event. */
export function providerDeliveryId(
	organizationId: string,
	subscriptionId: string,
	eventKey: string,
): Promise<string> {
	return sha256Hex(`${organizationId}:${subscriptionId}:${eventKey}`);
}

interface BodyRow {
	body: string;
}

export class DoProviderSubscriptionStore {
	private schemaReady = false;

	constructor(
		private readonly runner: DoSqlRunner,
		private readonly owner: { orgId: string; tediId: string },
	) {}

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS provider_subscriptions (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL,
				expires_at TEXT,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS provider_channels (
				id TEXT PRIMARY KEY,
				subscription_id TEXT NOT NULL,
				status TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				body TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS provider_deliveries (
				id TEXT PRIMARY KEY,
				subscription_id TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				lease_until INTEGER,
				payload TEXT
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS provider_subscription_ops (
				op_id TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				result TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS provider_entitlement_floor (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				epoch INTEGER NOT NULL
			)
		`;
		this.schemaReady = true;
	}

	private admit(access: ProviderSubscriptionAccess, now: number): void {
		this.ensureSchema();
		if (access.orgId !== this.owner.orgId)
			throw new ProviderSubscriptionDeniedError("wrong_organization");
		if (access.tediId !== this.owner.tediId)
			throw new ProviderSubscriptionDeniedError("wrong_tedi");
		const floor =
			this.runner.sql<{ epoch: number }>`
				SELECT epoch FROM provider_entitlement_floor WHERE id = 1
			`[0]?.epoch ?? 0;
		if (access.entitlementEpoch < floor)
			throw new ProviderSubscriptionDeniedError("stale_entitlement");
		if (access.entitlementExpiresAt <= now)
			throw new ProviderSubscriptionDeniedError("expired_entitlement");
		if (access.entitlementEpoch > floor)
			this.runner.sql`
				INSERT INTO provider_entitlement_floor (id, epoch) VALUES (1, ${access.entitlementEpoch})
				ON CONFLICT (id) DO UPDATE SET epoch = MAX(epoch, excluded.epoch)
			`;
	}

	private subscription(id: string): ProviderSubscriptionRecord | undefined {
		const row = this.runner.sql<BodyRow>`
			SELECT body FROM provider_subscriptions WHERE id = ${id}
		`[0];
		return row
			? (JSON.parse(row.body) as ProviderSubscriptionRecord)
			: undefined;
	}

	private channel(id: string): ProviderChannelRecord | undefined {
		const row = this.runner.sql<BodyRow>`
			SELECT body FROM provider_channels WHERE id = ${id}
		`[0];
		return row ? (JSON.parse(row.body) as ProviderChannelRecord) : undefined;
	}

	private assertOwned(row: { organizationId: string; tediId?: string }): void {
		if (row.organizationId !== this.owner.orgId)
			throw new ProviderSubscriptionDeniedError("wrong_organization");
		if (row.tediId !== undefined && row.tediId !== this.owner.tediId)
			throw new ProviderSubscriptionDeniedError("wrong_tedi");
	}

	private once<T>(
		opId: string,
		request: unknown,
		apply: () => T,
	): { value: T; replayed: boolean } {
		const fingerprint = JSON.stringify(request);
		const prior = this.runner.sql<{ fingerprint: string; result: string }>`
			SELECT fingerprint, result FROM provider_subscription_ops WHERE op_id = ${opId}
		`[0];
		if (prior) {
			if (prior.fingerprint !== fingerprint)
				throw new ProviderSubscriptionDeniedError("operation_conflict");
			return { value: JSON.parse(prior.result) as T, replayed: true };
		}
		const value = apply();
		this.runner.sql`
			INSERT INTO provider_subscription_ops (op_id, fingerprint, result)
			VALUES (${opId}, ${fingerprint}, ${JSON.stringify(value ?? null)})
		`;
		return { value, replayed: false };
	}

	/**
	 * Copy one subscription and its channels in under their original ids. Owner
	 * is checked first and the same id with different content is refused before
	 * anything is written; an identical row is left alone, so a retry is safe.
	 */
	restoreSubscription(
		access: ProviderSubscriptionAccess,
		input: {
			opId: string;
			subscription: ProviderSubscriptionRecord;
			channels: ProviderChannelRecord[];
		},
		now = Date.now(),
	): { inserted: number; unchanged: number; replayed: boolean } {
		this.admit(access, now);
		const { value, replayed } = this.once(input.opId, input, () => {
			this.assertOwned(input.subscription);
			for (const c of input.channels) {
				this.assertOwned(c);
				if (c.subscriptionId !== input.subscription.id)
					throw new ProviderSubscriptionDeniedError("row_conflict");
			}
			let inserted = 0;
			let unchanged = 0;
			const fresh: Array<() => void> = [];
			const sub = input.subscription;
			const priorSub = this.runner.sql<BodyRow>`
				SELECT body FROM provider_subscriptions WHERE id = ${sub.id}
			`[0];
			if (!priorSub) {
				inserted++;
				fresh.push(
					() => this.runner.sql`
						INSERT INTO provider_subscriptions (id, status, expires_at, body)
						VALUES (${sub.id}, ${sub.status}, ${sub.expiresAt}, ${JSON.stringify(sub)})
					`,
				);
			} else if (priorSub.body !== JSON.stringify(sub))
				throw new ProviderSubscriptionDeniedError("row_conflict");
			else unchanged++;
			for (const c of input.channels) {
				const prior = this.runner.sql<BodyRow>`
					SELECT body FROM provider_channels WHERE id = ${c.id}
				`[0];
				if (!prior) {
					inserted++;
					fresh.push(
						() => this.runner.sql`
							INSERT INTO provider_channels (id, subscription_id, status, expires_at, body)
							VALUES (${c.id}, ${c.subscriptionId}, ${c.status}, ${c.expiresAt}, ${JSON.stringify(c)})
						`,
					);
				} else if (prior.body !== JSON.stringify(c))
					throw new ProviderSubscriptionDeniedError("row_conflict");
				else unchanged++;
			}
			for (const write of fresh) write();
			return { inserted, unchanged };
		});
		return { ...value, replayed };
	}

	/**
	 * Accept one provider event for a channel core already routed here. The
	 * subscription must be live; the delivery id dedupes a replay, including
	 * one already sent or discarded.
	 */
	receive(
		access: ProviderSubscriptionAccess,
		input: {
			channelId: string;
			deliveryId: string;
			payload?: unknown;
		},
		now = Date.now(),
	): { accepted: true; duplicate: boolean } {
		this.admit(access, now);
		const channel = this.channel(input.channelId);
		if (
			!channel ||
			channel.status === "stopped" ||
			Date.parse(channel.expiresAt) <= now
		)
			throw new ProviderSubscriptionDeniedError("unknown_channel");
		const sub = this.subscription(channel.subscriptionId);
		if (!sub) throw new ProviderSubscriptionDeniedError("unknown_channel");
		if (
			sub.status === "disabled" ||
			(sub.expiresAt !== null && Date.parse(sub.expiresAt) <= now)
		)
			throw new ProviderSubscriptionDeniedError("subscription_revoked");
		const existing = this.runner.sql<{ id: string }>`
			SELECT id FROM provider_deliveries WHERE id = ${input.deliveryId}
		`[0];
		if (existing) return { accepted: true, duplicate: true };
		this.runner.sql`
			INSERT INTO provider_deliveries (id, subscription_id, status, attempts, payload)
			VALUES (${input.deliveryId}, ${sub.id}, 'pending', 0,
				${input.payload === undefined ? null : JSON.stringify(input.payload)})
		`;
		return { accepted: true, duplicate: false };
	}

	/** Revoke now: refuse new events and discard what is pending. */
	revoke(
		access: ProviderSubscriptionAccess,
		subscriptionId: string,
		now = Date.now(),
	): { discarded: number } {
		this.admit(access, now);
		const sub = this.subscription(subscriptionId);
		if (!sub) throw new ProviderSubscriptionDeniedError("unknown_channel");
		this.runner.sql`
			UPDATE provider_subscriptions
			SET status = 'disabled',
				body = ${JSON.stringify({ ...sub, status: "disabled" })}
			WHERE id = ${subscriptionId}
		`;
		const pending = this.runner.sql<{ id: string }>`
			SELECT id FROM provider_deliveries
			WHERE subscription_id = ${subscriptionId} AND status = 'pending'
		`;
		this.runner.sql`
			UPDATE provider_deliveries SET status = 'discarded', lease_until = NULL
			WHERE subscription_id = ${subscriptionId} AND status = 'pending'
		`;
		return { discarded: pending.length };
	}

	/**
	 * Lease the next pending delivery of a live subscription. A delivery whose
	 * subscription was revoked meanwhile is discarded instead of handed out.
	 */
	claimDelivery(
		access: ProviderSubscriptionAccess,
		leaseMs = 60_000,
		now = Date.now(),
	): ProviderDelivery | null {
		this.admit(access, now);
		for (;;) {
			const row = this.runner.sql<{
				id: string;
				subscription_id: string;
				attempts: number;
				payload: string | null;
			}>`
				SELECT id, subscription_id, attempts, payload FROM provider_deliveries
				WHERE status = 'pending' AND (lease_until IS NULL OR lease_until < ${now})
				ORDER BY id LIMIT 1
			`[0];
			if (!row) return null;
			const sub = this.subscription(row.subscription_id);
			if (!sub || sub.status === "disabled") {
				this.runner.sql`
					UPDATE provider_deliveries SET status = 'discarded', lease_until = NULL
					WHERE id = ${row.id}
				`;
				continue;
			}
			this.runner.sql`
				UPDATE provider_deliveries
				SET lease_until = ${now + leaseMs}, attempts = attempts + 1
				WHERE id = ${row.id}
			`;
			return {
				id: row.id,
				subscriptionId: row.subscription_id,
				payload: row.payload === null ? null : JSON.parse(row.payload),
				attempts: row.attempts + 1,
			};
		}
	}

	/** Settle a leased delivery once; a second settle or a lost lease is a no-op. */
	settleDelivery(
		access: ProviderSubscriptionAccess,
		deliveryId: string,
		status: "sent" | "discarded",
		now = Date.now(),
	): boolean {
		this.admit(access, now);
		const row = this.runner.sql<{ id: string }>`
			SELECT id FROM provider_deliveries
			WHERE id = ${deliveryId} AND status = 'pending' AND lease_until >= ${now}
		`[0];
		if (!row) return false;
		this.runner.sql`
			UPDATE provider_deliveries SET status = ${status}, lease_until = NULL
			WHERE id = ${deliveryId}
		`;
		return true;
	}

	/** Parity readout against the D1 rows during a guarded migration. */
	counts(access: ProviderSubscriptionAccess, now = Date.now()) {
		this.admit(access, now);
		const n = (table: string) =>
			table === "s"
				? this.runner.sql<{
						n: number;
					}>`SELECT COUNT(*) AS n FROM provider_subscriptions`[0]!.n
				: table === "c"
					? this.runner.sql<{
							n: number;
						}>`SELECT COUNT(*) AS n FROM provider_channels`[0]!.n
					: this.runner.sql<{
							n: number;
						}>`SELECT COUNT(*) AS n FROM provider_deliveries`[0]!.n;
		return { subscriptions: n("s"), channels: n("c"), deliveries: n("d") };
	}
}
