import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
	DoProviderSubscriptionStore,
	ProviderSubscriptionDeniedError,
	providerDeliveryId,
	verifyIngressRoute,
	type ProviderChannelRecord,
	type ProviderIngressRoute,
	type ProviderSubscriptionAccess,
	type ProviderSubscriptionRecord,
} from "./provider-subscription-store-do";

const owner = { orgId: "org-a", tediId: "tedi-a" };
const now = Date.parse("2026-11-30T12:00:00Z");
const later = "2027-01-01T00:00:00Z";
const token = "callback-token";

async function hash(value: string) {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return [...new Uint8Array(bytes)]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
}

function fresh() {
	const db = new Database(":memory:");
	const runner = {
		sql<T>(
			strings: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(strings.join("?")).all(...values) as T[];
		},
	};
	return new DoProviderSubscriptionStore(runner, owner);
}
const access = (over: Partial<ProviderSubscriptionAccess> = {}) => ({
	...owner,
	entitlementEpoch: 5,
	entitlementExpiresAt: now + 60_000,
	...over,
});
const denied = (fn: () => unknown, code: string) =>
	assert.throws(
		fn,
		(e) => e instanceof ProviderSubscriptionDeniedError && e.code === code,
	);

const subscription = (
	over: Partial<ProviderSubscriptionRecord> = {},
): ProviderSubscriptionRecord => ({
	id: "sub-1",
	organizationId: owner.orgId,
	tediId: owner.tediId,
	adapter: "github_webhook",
	status: "active",
	expiresAt: later,
	state: { resourceKey: "acme/repo", wakeWindowCount: 0 },
	...over,
});
const channel = (
	over: Partial<ProviderChannelRecord> = {},
): ProviderChannelRecord => ({
	id: "chan-1",
	subscriptionId: "sub-1",
	organizationId: owner.orgId,
	status: "active",
	expiresAt: later,
	state: { signingSecretCiphertext: "sealed" },
	...over,
});
async function route(): Promise<ProviderIngressRoute> {
	return {
		channelId: "chan-1",
		organizationId: owner.orgId,
		tediId: owner.tediId,
		subscriptionId: "sub-1",
		adapter: "github_webhook",
		tokenHash: await hash(token),
		status: "active",
		expiresAt: later,
	};
}

const rejects = async (promise: Promise<unknown>, code: string) =>
	assert.rejects(
		promise,
		(e) => e instanceof ProviderSubscriptionDeniedError && e.code === code,
	);

// One event replayed through the old ingress token and the owner store is one
// delivery; after revocation the same channel is denied and nothing is pending.
{
	const store = fresh();
	store.restoreSubscription(
		access(),
		{ opId: "restore-1", subscription: subscription(), channels: [channel()] },
		now,
	);
	const ingress = await route();
	const deliveryId = await providerDeliveryId(
		owner.orgId,
		"sub-1",
		"github:delivery-42",
	);
	const receive = async () => {
		const routed = await verifyIngressRoute(ingress, token, now);
		assert.deepEqual(routed, { ...owner, subscriptionId: "sub-1" });
		return store.receive(
			access(),
			{ channelId: ingress.channelId, deliveryId, payload: { n: 1 } },
			now,
		);
	};
	assert.deepEqual(await receive(), { accepted: true, duplicate: false });
	assert.deepEqual(await receive(), { accepted: true, duplicate: true });

	const claimed = store.claimDelivery(access(), 60_000, now);
	assert.equal(claimed?.id, deliveryId);
	assert.deepEqual(claimed?.payload, { n: 1 });
	assert.equal(store.claimDelivery(access(), 60_000, now), null);
	assert.equal(store.settleDelivery(access(), deliveryId, "sent", now), true);
	assert.equal(store.settleDelivery(access(), deliveryId, "sent", now), false);
	// A replay after the delivery was sent is still a duplicate.
	assert.deepEqual(await receive(), { accepted: true, duplicate: true });
	assert.equal(store.counts(access(), now).deliveries, 1);

	// A second event is pending, then revoked before it is claimed.
	const second = await providerDeliveryId(owner.orgId, "sub-1", "github:43");
	store.receive(access(), { channelId: "chan-1", deliveryId: second }, now);
	assert.deepEqual(store.revoke(access(), "sub-1", now), { discarded: 1 });
	denied(
		() =>
			store.receive(access(), { channelId: "chan-1", deliveryId: "new" }, now),
		"subscription_revoked",
	);
	assert.equal(store.claimDelivery(access(), 60_000, now), null);
}

// Core ingress refuses a wrong token, a stopped channel and an unknown one.
{
	const ingress = await route();
	await rejects(verifyIngressRoute(ingress, "nope", now), "invalid_token");
	await rejects(
		verifyIngressRoute({ ...ingress, status: "stopped" }, token, now),
		"unknown_channel",
	);
	await rejects(verifyIngressRoute(undefined, token, now), "unknown_channel");
}

// Another organization, another tedi, stale and expired entitlements are refused.
{
	const store = fresh();
	const input = {
		opId: "r",
		subscription: subscription(),
		channels: [channel()],
	};
	denied(
		() => store.restoreSubscription(access({ orgId: "org-b" }), input, now),
		"wrong_organization",
	);
	denied(
		() => store.restoreSubscription(access({ tediId: "tedi-b" }), input, now),
		"wrong_tedi",
	);
	denied(
		() =>
			store.restoreSubscription(
				access(),
				{ ...input, subscription: subscription({ organizationId: "org-b" }) },
				now,
			),
		"wrong_organization",
	);
	store.restoreSubscription(access({ entitlementEpoch: 7 }), input, now);
	denied(
		() => store.counts(access({ entitlementEpoch: 6 }), now),
		"stale_entitlement",
	);
	denied(
		() =>
			store.counts(
				access({ entitlementEpoch: 7, entitlementExpiresAt: now }),
				now,
			),
		"expired_entitlement",
	);
}

// Restore keeps ids, is repeatable, and refuses a conflicting row.
{
	const store = fresh();
	const input = {
		opId: "r1",
		subscription: subscription(),
		channels: [channel()],
	};
	assert.deepEqual(store.restoreSubscription(access(), input, now), {
		inserted: 2,
		unchanged: 0,
		replayed: false,
	});
	assert.equal(store.restoreSubscription(access(), input, now).replayed, true);
	assert.deepEqual(
		store.restoreSubscription(access(), { ...input, opId: "r2" }, now),
		{ inserted: 0, unchanged: 2, replayed: false },
	);
	denied(
		() =>
			store.restoreSubscription(
				access(),
				{
					opId: "r3",
					subscription: subscription({ state: { resourceKey: "other" } }),
					channels: [],
				},
				now,
			),
		"row_conflict",
	);
}
