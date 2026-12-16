import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	createProviderEventSubscription,
	disableProviderEventSubscriptionsByConnection,
	getProviderEventSubscription,
	updateProviderEventSubscription,
	addProviderEventDelivery,
	claimProviderEventDelivery,
	listPendingProviderEventDeliveries,
	listSentProviderEventDeliveries,
	hasEarlierPendingProviderEventDelivery,
	settleProviderEventDelivery,
	reclaimProviderEventAdmission,
	settleProviderEventAdmission,
	claimProviderEventSubscription,
	dueProviderEventSubscriptions,
	pruneProviderEvents,
	addProviderEventChannel,
	claimProviderEventWake,
	listProviderEventSubscriptions,
	listProviderEventChannels,
	listConversationWakeSubscriptions,
} from "./provider-events";
function fixture(extraSql = "") {
	const sql = new DatabaseSync(":memory:");
	sql.exec(
		`CREATE TABLE provider_event_subscriptions(id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,adapter TEXT NOT NULL,provider_id TEXT NOT NULL,connection_instance_id TEXT,resource_key TEXT NOT NULL,mcp_app_id TEXT,mcp_protocol_version TEXT,event_arguments TEXT,event_cursor TEXT,max_wakes_per_hour INTEGER,wake_window_started_at TEXT,wake_window_count INTEGER NOT NULL DEFAULT 0,connection_scope TEXT NOT NULL DEFAULT 'tenant',personal_owner_user_id TEXT,workspace_id TEXT,workspace_resource_id TEXT,delegation_id TEXT,execution_tool_id TEXT,resource_delegation_ids TEXT NOT NULL DEFAULT '[]',tedi_id TEXT NOT NULL,skill_id TEXT NOT NULL,skill_revision INTEGER NOT NULL,wake_conversation_id TEXT,wake_once INTEGER NOT NULL DEFAULT false,delivery_mode TEXT NOT NULL,status TEXT NOT NULL,expires_at TEXT,next_reconcile_at TEXT NOT NULL,last_notification_at TEXT,last_dispatch_at TEXT,last_error TEXT,lease_until TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);CREATE TABLE provider_event_channels(id TEXT PRIMARY KEY,subscription_id TEXT NOT NULL,organization_id TEXT NOT NULL,token_hash TEXT NOT NULL,signing_secret_ciphertext TEXT,provider_channel_id TEXT,resource_id TEXT,status TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL);CREATE TABLE provider_event_deliveries(id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,subscription_id TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,payload TEXT,lease_until TEXT,created_at TEXT NOT NULL,sent_at TEXT);${extraSql}`,
	);
	return createDbQueryClient(createD1Facade(sql));
}
type Db = ReturnType<typeof fixture>;
type SubscriptionPatch = Parameters<typeof updateProviderEventSubscription>[3];
const row = {
	id: "sub",
	organizationId: "org-a",
	adapter: "google_calendar" as const,
	providerId: "google",
	resourceKey: "cal-a",
	tediId: "tedi",
	skillId: "skill",
	skillRevision: 1,
	deliveryMode: "push" as const,
	status: "active" as const,
	nextReconcileAt: "2026-01-01",
	createdAt: "2026-01-01",
	updatedAt: "2026-01-01",
};
const delivery = (
	overrides: Partial<Parameters<typeof addProviderEventDelivery>[1]> = {},
) => ({
	id: "event",
	organizationId: "org-a",
	subscriptionId: "sub",
	status: "pending" as const,
	createdAt: "2026-01-01",
	...overrides,
});
const channel = (
	overrides: Partial<Parameters<typeof addProviderEventChannel>[1]>,
) => ({
	id: "channel",
	subscriptionId: "sub",
	organizationId: "org-a",
	tokenHash: "hash",
	status: "stopped" as const,
	expiresAt: "2026-02-01",
	createdAt: "2026-01-01",
	...overrides,
});
const updateSub = (
	db: Db,
	patch: SubscriptionPatch,
	lease?: string,
	org = "org-a",
) => updateProviderEventSubscription(db, org, "sub", patch, lease);
const claimSub = (db: Db, now: string, lease: string) =>
	claimProviderEventSubscription(db, "org-a", "sub", now, lease);
const getSub = (db: Db) => getProviderEventSubscription(db, "org-a", "sub");
const claimEvent = (db: Db, org: string, now: string, lease: string) =>
	claimProviderEventDelivery(db, "event", org, now, lease);
const settleEvent = (
	db: Db,
	lease: string,
	status: "sent" | "pending",
	now: string,
	retryLease?: string,
) =>
	settleProviderEventDelivery(
		db,
		"event",
		"org-a",
		lease,
		status,
		now,
		retryLease,
	);
const pending = (db: Db, now: string) =>
	listPendingProviderEventDeliveries(db, now);

describe("provider event D1 authority and outbox", () => {
	it("backs off expired error subscriptions and permits recovery after the retry time", async () => {
		const db = fixture();
		await createProviderEventSubscription(db, {
			...row,
			expiresAt: "2026-01-02T00:00:00.000Z",
		});
		await updateSub(db, {
			status: "error",
			lastError: "Provider request failed (503)",
			nextReconcileAt: "2026-01-02T00:05:00.000Z",
			leaseUntil: null,
		});
		for (const now of ["2026-01-02T00:00:01.000Z", "2026-01-02T00:05:00.000Z"])
			expect(await dueProviderEventSubscriptions(db, now)).toEqual([]);
		const now = "2026-01-02T00:05:00.001Z";
		expect(await dueProviderEventSubscriptions(db, now)).toMatchObject([
			{ id: "sub", status: "error" },
		]);
		const leaseUntil = "2026-01-02T00:06:00.000Z";
		expect(await claimSub(db, now, leaseUntil)).toBe(true);
		expect(await dueProviderEventSubscriptions(db, now)).toEqual([]);
		expect(
			await updateSub(
				db,
				{
					status: "active",
					lastError: null,
					expiresAt: "2026-01-03T00:00:00.000Z",
					nextReconcileAt: "2026-01-02T00:10:00.000Z",
					leaseUntil: null,
				},
				leaseUntil,
			),
		).toMatchObject([{ id: "sub", status: "active", lastError: null }]);
		expect(await dueProviderEventSubscriptions(db, now)).toEqual([]);
		expect(
			await dueProviderEventSubscriptions(db, "2026-01-02T00:10:00.001Z"),
		).toMatchObject([{ id: "sub", status: "active" }]);
	});

	it.each([
		["active", "2026-01-01", "2026-01-03", null, true],
		["active", null, "2026-01-01", null, true],
		["error", null, "2026-01-01", null, true],
		["error", "2026-01-01", "2026-01-01", "2026-01-03", false],
		["error", "2026-01-01", "2026-01-01", "2026-01-01", true],
		["disabled", "2026-01-01", "2026-01-01", null, false],
	] as const)(
		"selects due subscriptions with %s, expiry %s, reconcile %s and lease %s",
		async (status, expiresAt, nextReconcileAt, leaseUntil, due) => {
			const db = fixture();
			await createProviderEventSubscription(db, {
				...row,
				status,
				expiresAt,
				nextReconcileAt,
				leaseUntil,
			});
			expect(
				await dueProviderEventSubscriptions(db, "2026-01-02"),
			).toHaveLength(due ? 1 : 0);
		},
	);

	it("fences maintenance writes after another worker replaces the claimed lease", async () => {
		const db = fixture();
		await createProviderEventSubscription(db, row);
		expect(await claimSub(db, "2026-01-02", "2026-01-03")).toBe(true);
		expect(await claimSub(db, "2026-01-04", "2026-01-05")).toBe(true);
		const current = await getSub(db);
		for (const patch of [
			{ status: "active", expiresAt: "2026-02-01" },
			{ status: "error", lastError: "stale failure", leaseUntil: null },
			{ eventCursor: "stale cursor", lastNotificationAt: "2026-01-04" },
			{ status: "active", nextReconcileAt: "2026-02-01", leaseUntil: null },
		] satisfies SubscriptionPatch[]) {
			expect(await updateSub(db, patch, "2026-01-03")).toEqual([]);
			expect(await getSub(db)).toEqual(current);
		}
		expect(
			await updateSub(db, { expiresAt: "2026-02-01" }, "2026-01-05", "org-b"),
		).toEqual([]);
		const fresh = { expiresAt: "2026-02-01", eventCursor: "current cursor" };
		expect(await updateSub(db, fresh, "2026-01-05")).toHaveLength(1);
		const release = { status: "active", leaseUntil: null } as const;
		expect(await updateSub(db, release, "2026-01-05")).toHaveLength(1);
		expect(await updateSub(db, { status: "error" }, "2026-01-05")).toEqual([]);
		expect(await getSub(db)).toMatchObject({
			status: "active",
			expiresAt: "2026-02-01",
			eventCursor: "current cursor",
			leaseUntil: null,
		});
	});
	it("isolates records and cannot revive a concurrently disabled subscription", async () => {
		const db = fixture();
		await createProviderEventSubscription(db, row);
		expect(
			await getProviderEventSubscription(db, "org-b", "sub"),
		).toBeUndefined();
		expect(
			await updateSub(db, { status: "disabled" }, undefined, "org-b"),
		).toEqual([]);
		await updateSub(db, { status: "disabled" });
		expect(await updateSub(db, { status: "active" })).toEqual([]);
		expect(await claimSub(db, "2026-01-02", "2026-01-03")).toBe(false);
	});
	it("deduplicates redelivery and recovers expired claims without losing pending events", async () => {
		const db = fixture();
		const payload = { trust: "untrusted", eventId: "e1" };
		expect(
			await addProviderEventDelivery(db, delivery({ payload })),
		).toMatchObject([{ payload }]);
		expect(await addProviderEventDelivery(db, delivery({ payload }))).toEqual(
			[],
		);
		expect(await pending(db, "2026-01-02")).toMatchObject([
			{ id: "event", payload },
		]);
		expect(await claimEvent(db, "org-b", "2026-01-02", "2026-01-03")).toBe(
			false,
		);
		expect(await claimEvent(db, "org-a", "2026-01-02", "2026-01-03")).toBe(
			true,
		);
		expect(await claimEvent(db, "org-a", "2026-01-02", "2026-01-03")).toBe(
			false,
		);
		expect(await pending(db, "2026-01-02")).toEqual([]);
		expect(await claimEvent(db, "org-a", "2026-01-04", "2026-01-05")).toBe(
			true,
		);
		// A stale claimant cannot settle the reclaimed delivery.
		expect(await settleEvent(db, "2026-01-03", "pending", "2026-01-04")).toBe(
			false,
		);
		await settleEvent(db, "2026-01-05", "pending", "2026-01-04", "2026-01-06");
		expect(await pending(db, "2026-01-05")).toEqual([]);
		expect(await pending(db, "2026-01-07")).toEqual([
			expect.objectContaining({ id: "event" }),
		]);
		expect(await settleEvent(db, "2026-01-06", "sent", "2026-01-07")).toBe(
			true,
		);
		expect(await pending(db, "2026-01-08")).toEqual([]);
	});
	it("holds the terminal wake while earlier updates are leased and pending", async () => {
		const db = fixture();
		const terminal = {
			id: "end",
			organizationId: "org-a",
			subscriptionId: "sub",
			createdAt: "2026-01-02",
		};
		await addProviderEventDelivery(
			db,
			delivery({ createdAt: "2026-01-02", leaseUntil: "2026-01-04" }),
		);
		expect(
			await hasEarlierPendingProviderEventDelivery(db, terminal, "2026-01-03"),
		).toBe(true);
		await settleEvent(db, "2026-01-04", "sent", "2026-01-03");
		expect(
			await hasEarlierPendingProviderEventDelivery(db, terminal, "2026-01-03"),
		).toBe(false);
	});
	it("keeps admitting deliveries undispatchable until admission settles them", async () => {
		const db = fixture();
		await addProviderEventDelivery(
			db,
			delivery({ status: "admitting", leaseUntil: "2026-01-02" }),
		);
		const reclaim = (org: string, now: string, until: string) =>
			reclaimProviderEventAdmission(db, "event", org, now, until);
		const settle = (lease: string) =>
			settleProviderEventAdmission(db, "event", "org-a", lease, "pending");
		expect(await pending(db, "2026-01-09")).toEqual([]);
		expect(await claimEvent(db, "org-a", "2026-01-09", "2026-01-10")).toBe(
			false,
		);
		// Only an expired admission lease can be retaken, and only by its organization.
		expect(await reclaim("org-a", "2026-01-01", "2026-01-03")).toBe(false);
		expect(await reclaim("org-b", "2026-01-04", "2026-01-05")).toBe(false);
		expect(await reclaim("org-a", "2026-01-04", "2026-01-05")).toBe(true);
		// The superseded admission cannot settle; the current one can.
		expect(await settle("2026-01-02")).toBe(false);
		expect(await settle("2026-01-05")).toBe(true);
		expect(await pending(db, "2026-01-06")).toEqual([
			expect.objectContaining({ id: "event", leaseUntil: null }),
		]);
		expect(await reclaim("org-a", "2026-01-09", "2026-01-10")).toBe(false);
	});
});

it("spends one hourly wake budget per subscription and organization, then resets with the window", async () => {
	const db = fixture();
	const mcp = { adapter: "mcp_events", resourceKey: "vendor.alert" } as const;
	await createProviderEventSubscription(db, { ...row, ...mcp });
	await createProviderEventSubscription(db, {
		...row,
		...mcp,
		id: "sub-b",
		organizationId: "org-b",
	});
	const wake = (org: string, id: string, now: string, windowStart: string) =>
		claimProviderEventWake(db, org, id, now, windowStart, 2);
	for (const [org, id, now, expected] of [
		["org-a", "sub", "2026-01-02T00:00", true],
		["org-a", "sub", "2026-01-02T00:01", true],
		["org-a", "sub", "2026-01-02T00:02", false],
		// Another organization's id never spends or reads this budget.
		["org-b", "sub", "2026-01-02T00:02", false],
		["org-b", "sub-b", "2026-01-02T00:02", true],
	] as const)
		expect(await wake(org, id, now, "2026-01-01")).toBe(expected);
	// A window that started before the new window start resets the count.
	expect(
		await wake("org-a", "sub", "2026-01-02T01:05", "2026-01-02T00:05"),
	).toBe(true);
	expect(await getSub(db)).toMatchObject({
		wakeWindowStartedAt: "2026-01-02T01:05",
		wakeWindowCount: 1,
	});
	await updateSub(db, { status: "disabled" });
	expect(
		await wake("org-a", "sub", "2026-01-03T00:00", "2026-01-02T23:00"),
	).toBe(false);
});

it("applies personal subscription visibility before the inventory limit", async () => {
	const db = fixture();
	const personal = { connectionScope: "user" } as const;
	for (let index = 0; index < 100; index += 1)
		await createProviderEventSubscription(db, {
			...row,
			...personal,
			id: `personal-${index}`,
			personalOwnerUserId: "another-user",
		});
	await createProviderEventSubscription(db, {
		...row,
		...personal,
		id: "visible",
		personalOwnerUserId: "caller",
	});
	const visible = await listProviderEventSubscriptions(db, "org-a", {
		personalOwnerUserId: "caller",
	});
	expect(visible.map((subscription) => subscription.id)).toEqual(["visible"]);
});

it("lists active channels even when newer stopped channel history fills the page", async () => {
	const db = fixture();
	for (let index = 0; index < 100; index++) {
		const minute = `${Math.floor(index / 60)}`.padStart(2, "0");
		const createdAt = `2026-01-02T${minute}:${`${index % 60}`.padStart(2, "0")}:00`;
		await addProviderEventChannel(
			db,
			channel({ id: `stopped-${index}`, createdAt }),
		);
	}
	await addProviderEventChannel(
		db,
		channel({ id: "active", status: "active" }),
	);
	expect(await listProviderEventChannels(db, "org-a", "sub")).toMatchObject([
		{ id: "active", status: "active" },
	]);
});

it("prunes expired callback capabilities and completed deliveries while retaining pending retries", async () => {
	const db = fixture();
	await addProviderEventChannel(db, channel({ expiresAt: "2026-01-01" }));
	await addProviderEventDelivery(db, delivery({ id: "sent", status: "sent" }));
	await addProviderEventDelivery(db, delivery({ id: "pending" }));
	expect(await pruneProviderEvents(db, "2026-03-01", "2026-02-01")).toEqual({
		channels: 1,
		deliveries: 1,
	});
	expect(await pending(db, "2026-03-01")).toHaveLength(1);
});

describe("connection disconnect revocation", () => {
	const statuses = (db: Db, records: (readonly [string, string])[]) =>
		Promise.all(
			records.map(
				async ([org, id]) =>
					(await getProviderEventSubscription(db, org, id))?.status,
			),
		);
	it("disables all exact organization-account subscriptions and fences in-flight renewals", async () => {
		const db = fixture();
		for (const [id, organizationId, connectionInstanceId, connectionScope] of [
			["one", "org-a", "slot", "tenant"],
			["two", "org-a", "slot", "tenant"],
			["other-org", "org-b", "slot", "tenant"],
			["other-slot", "org-a", "other", "tenant"],
			["personal", "org-a", "slot", "user"],
		] as const)
			await createProviderEventSubscription(db, {
				...row,
				id,
				organizationId,
				connectionInstanceId,
				connectionScope,
				leaseUntil: "lease",
			});
		const disable = () =>
			disableProviderEventSubscriptionsByConnection(
				db,
				{ organizationId: "org-a" },
				"slot",
			);
		expect(await disable()).toHaveLength(2);
		for (const id of ["one", "two"]) {
			expect(await getProviderEventSubscription(db, "org-a", id)).toMatchObject(
				{ status: "disabled", leaseUntil: null },
			);
			expect(
				await updateProviderEventSubscription(
					db,
					"org-a",
					id,
					{ status: "active" },
					"lease",
				),
			).toEqual([]);
		}
		expect(
			await statuses(db, [
				["org-b", "other-org"],
				["org-a", "other-slot"],
				["org-a", "personal"],
			]),
		).toEqual(["active", "active", "active"]);
		expect(await disable()).toEqual([]);
	});
	it("revokes a personal account across organizations without revoking another owner or tenant", async () => {
		const db = fixture();
		for (const [id, organizationId, personalOwnerUserId, connectionScope] of [
			["one", "org-a", "alice", "user"],
			["two", "org-b", "alice", "user"],
			["bob", "org-a", "bob", "user"],
			["tenant", "org-a", "alice", "tenant"],
		] as const)
			await createProviderEventSubscription(db, {
				...row,
				id,
				organizationId,
				personalOwnerUserId,
				connectionScope,
				connectionInstanceId: "slot",
			});
		expect(
			await disableProviderEventSubscriptionsByConnection(
				db,
				{ userId: "alice" },
				"slot",
			),
		).toHaveLength(2);
		expect(
			await statuses(db, [
				["org-a", "one"],
				["org-b", "two"],
				["org-a", "bob"],
				["org-a", "tenant"],
			]),
		).toEqual(["disabled", "disabled", "active", "active"]);
	});
	it("reads only sent receipts for the requested organization and delivery IDs", async () => {
		const db = fixture();
		const sentAt = "2026-01-01T01:00:00.000Z";
		for (const [id, organizationId, status] of [
			["check-in", "org-a", "sent"],
			["retrying", "org-a", "pending"],
			["discarded", "org-a", "discarded"],
			["incoming-event", "org-a", "sent"],
			["other-org", "org-b", "sent"],
		] as const)
			await addProviderEventDelivery(
				db,
				delivery({
					id,
					organizationId,
					status,
					subscriptionId: "trigger",
					sentAt: status === "sent" ? sentAt : null,
					payload: { notice: "Internal content" },
				}),
			);
		expect(
			await listSentProviderEventDeliveries(db, "org-a", [
				"check-in",
				"retrying",
				"discarded",
				"other-org",
			]),
		).toEqual([{ subscriptionId: "trigger", sentAt }]);
	});
	it("lists only the conversation's active wake triggers, naming the org's own app", async () => {
		const db = fixture(
			"CREATE TABLE apps(id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,name TEXT NOT NULL);INSERT INTO apps VALUES('app-a','org-a','Fictional Coder'),('app-b','org-b','Other');",
		);
		const wake = {
			...row,
			adapter: "mcp_events" as const,
			providerId: "t3-code",
			resourceKey: "thread.run_settled",
			wakeConversationId: "home:c",
		};
		for (const [id, organizationId, mcpAppId, overrides] of [
			["mine", "org-a", "app-a", {}],
			["foreign-app", "org-a", "app-b", {}],
			["off", "org-a", "app-a", { status: "disabled" as const }],
			["elsewhere", "org-a", "app-a", { wakeConversationId: "home:d" }],
			["other-org", "org-b", "app-b", {}],
		] as const)
			await createProviderEventSubscription(db, {
				...wake,
				id,
				organizationId,
				mcpAppId,
				...overrides,
			});
		expect(
			await listConversationWakeSubscriptions(db, "org-a", "home:c"),
		).toMatchObject([
			{ id: "foreign-app", appName: null, eventName: "thread.run_settled" },
			{ id: "mine", appName: "Fictional Coder", wakeConversationId: "home:c" },
		]);
	});
});
