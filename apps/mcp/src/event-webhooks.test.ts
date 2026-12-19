import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	deliverDueEventWebhooks,
	type EventWebhookDependencies,
	subscribeEventWebhook,
	unsubscribeEventWebhook,
} from "./event-webhooks";
import { EventAccessDeniedError } from "./interaction-event-auth";
import { sendInteractionWebhook } from "./interaction-webhook-delivery";

const ORG = "10000000-0000-4000-8000-00000000000a";
const OTHER_ORG = "10000000-0000-4000-8000-00000000000b";
const ITEM = "20000000-0000-4000-8000-000000000001";
const SECRET_BYTES = "s".repeat(32);
const START = Date.parse("2026-10-15T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const env = {
	PLATFORM_SERVICE_TOKEN: "platform-service-token-for-tests",
} as unknown as CloudflareEnv;
const alice = {
	authorization: "Bearer alice",
	mcpUrl: "https://tedix.mcp.example/mcp",
};
const bob = { ...alice, authorization: "Bearer bob" };
const params = {
	name: "work.item.state_changed",
	arguments: { organization_id: ORG },
	delivery: {
		mode: "webhook",
		url: "https://hooks.example/tedix",
		secret: `whsec_${btoa(SECRET_BYTES)}`,
	},
	ttlMs: 2 * HOUR,
};

type Authority = Awaited<ReturnType<EventWebhookDependencies["authorize"]>>;
type Events = Authority["client"]["mcpEvents"];
type DeliveryService = NonNullable<
	NonNullable<Parameters<typeof deliverDueEventWebhooks>[1]>["service"]
>;
type Claimed = Awaited<
	ReturnType<DeliveryService["claimDueWebhookSubscriptions"]>
>["subscriptions"][number];
type Lease = Claimed & { status: string; nextAttemptAt: string };

function fixture({ alreadyAcknowledged = 0 } = {}) {
	let now = START;
	let lease: Lease | undefined;
	const feed: Array<{ sequence: number; org: string }> = [];
	const received: Array<{ headers: Headers; body: string }> = [];
	const accept = vi.fn(() => 204);
	const deleteSubscription = vi.fn<Events["deleteWebhookSubscription"]>(
		async () => ({ deleted: false }),
	);

	const pollWorkStateChanges: Events["pollWorkStateChanges"] = async ({
		afterSequence,
		limit,
	}) => {
		if (afterSequence == null) {
			return { events: [], afterSequence: feed.length, hasMore: false };
		}
		const pending = feed.slice(afterSequence);
		const page = pending.slice(0, limit);
		return {
			events: page.map(({ sequence, org }) => ({
				eventId: `evt_work_${sequence}`,
				timestamp: new Date(START).toISOString(),
				data: {
					organization_id: org,
					work_item_id: ITEM,
					change: "completed",
					disposition: "completed",
					attempt_id: null,
					attempt_outcome: null,
				},
			})),
			afterSequence: page.at(-1)?.sequence ?? afterSequence,
			hasMore: pending.length > page.length,
		};
	};

	const authorize = vi.fn<EventWebhookDependencies["authorize"]>(
		async (_env, credential) => {
			if (credential.organizationId !== ORG) {
				throw new EventAccessDeniedError("Organization not selected");
			}
			const owner =
				credential.authorization === alice.authorization ? "alice" : "bob";
			const mcpEvents = {
				pollWorkStateChanges,
				deleteWebhookSubscription: deleteSubscription,
				upsertWebhookSubscription: async (input) => {
					lease = {
						...input,
						organizationId: ORG,
						ownerSubject: owner,
						claimToken: "test-claim",
						status: "active",
						nextAttemptAt: new Date(now).toISOString(),
						consecutiveFailures: 0,
						rateWindowStartedAt: new Date(now).toISOString(),
						rateWindowCount: alreadyAcknowledged,
					};
					return {
						id: input.id,
						cursor: input.cursor,
						expiresAt: input.expiresAt,
					};
				},
			} satisfies Pick<
				Events,
				| "pollWorkStateChanges"
				| "deleteWebhookSubscription"
				| "upsertWebhookSubscription"
			>;
			return {
				client: { mcpEvents } as unknown as Authority["client"],
				organizationId: ORG,
				owner,
				expiresAt: START + 2 * HOUR,
			};
		},
	);
	const service: DeliveryService = {
		claimDueWebhookSubscriptions: async () => ({
			subscriptions:
				lease?.status === "active" && Date.parse(lease.nextAttemptAt) <= now
					? [lease]
					: [],
		}),
		recordWebhookDelivery: async (input) => {
			Object.assign(lease!, input);
			return { recorded: true };
		},
	};
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const body = init.body as string;
		const { type, challenge } = JSON.parse(body);
		if (type === "verification") return Response.json({ challenge });
		received.push({ headers: new Headers(init.headers), body });
		return new Response(null, { status: accept() });
	});

	const dependencies: EventWebhookDependencies = {
		authorize,
		send: sendInteractionWebhook,
		now: () => now,
	};
	return {
		accept,
		authorize,
		deleteSubscription,
		received,
		ids: () => received.map(({ headers }) => headers.get("webhook-id")),
		advance: (ms: number) => {
			now += ms;
		},
		change: (org = ORG) => feed.push({ sequence: feed.length + 1, org }),
		subscribe: (organizationId = ORG) =>
			subscribeEventWebhook(
				env,
				alice,
				{ ...params, arguments: { organization_id: organizationId } },
				dependencies,
			),
		unsubscribe: (caller = alice) =>
			unsubscribeEventWebhook(env, caller, params, dependencies),
		deliver: () => deliverDueEventWebhooks(env, { service, dependencies }),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("signs only new events from the subscribed organization", async () => {
	const f = fixture();
	await expect(f.subscribe(OTHER_ORG)).rejects.toMatchObject({ code: -32024 });
	f.change();
	await f.subscribe();
	f.change(OTHER_ORG); // A foreign event in the upstream page must not reach the callback.
	f.change();
	await f.deliver();
	await f.deliver();

	expect(f.ids()).toEqual(["evt_work_3"]);
	const { headers, body } = f.received[0]!;
	expect(JSON.parse(body)).toMatchObject({
		eventId: "evt_work_3",
		data: { organization_id: ORG },
	});
	const signature = createHmac("sha256", SECRET_BYTES)
		.update(`evt_work_3.${headers.get("webhook-timestamp")}.${body}`)
		.digest("base64");
	expect(headers.get("webhook-signature")).toBe(`v1,${signature}`);
});

it("scopes unsubscribe to the caller even inside the same organization", async () => {
	const f = fixture();
	const { id } = await f.subscribe();
	await f.unsubscribe(bob);
	expect(f.deleteSubscription.mock.calls[0]![0].id).not.toBe(id);
	await f.unsubscribe();
	expect(f.deleteSubscription).toHaveBeenLastCalledWith({ id });
});

it("returns retryable errors when subscribe and unsubscribe cannot check access", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const f = fixture();
	f.authorize.mockRejectedValue(new Error("Current consent unavailable"));
	const retryable = { code: -32603, data: { retryable: true } };
	await expect(f.subscribe()).rejects.toMatchObject(retryable);
	await expect(f.unsubscribe()).rejects.toMatchObject(retryable);
});

it("retries an unacknowledged page with stable IDs within the hourly cap", async () => {
	const f = fixture({ alreadyAcknowledged: 298 });
	await f.subscribe();
	f.change();
	f.change();
	f.change();
	f.accept.mockReturnValueOnce(204).mockReturnValueOnce(500);

	expect(await f.deliver()).toMatchObject({ failed: 1 });
	expect(f.ids()).toEqual(["evt_work_1", "evt_work_2"]);
	await f.deliver();
	expect(f.ids()).toHaveLength(2);

	f.advance(2 * MINUTE);
	await f.deliver();
	expect(await f.deliver()).toMatchObject({ rate_limited: 1 });
	expect(f.ids()).toEqual(["evt_work_1", "evt_work_2", "evt_work_1"]);

	f.advance(HOUR);
	await f.deliver();
	expect(f.ids().slice(3)).toEqual(["evt_work_2", "evt_work_3"]);
});

it("fails closed on an access outage and ends the lease on revocation", async () => {
	const f = fixture();
	await f.subscribe();
	f.change();
	f.authorize.mockRejectedValueOnce(new Error("Current consent unavailable"));
	expect(await f.deliver()).toMatchObject({ failed: 1 });
	f.advance(2 * MINUTE);
	f.authorize.mockRejectedValueOnce(new EventAccessDeniedError("Revoked"));
	expect(await f.deliver()).toMatchObject({ unhealthy: 1 });

	f.advance(31 * MINUTE);
	expect(await f.deliver()).toMatchObject({ claimed: 0 });
	expect(f.received).toHaveLength(0);
});
