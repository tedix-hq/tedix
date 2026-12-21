import { beforeEach, describe, it, expect, vi } from "vite-plus/test";
import type { BaseContext } from "../../rpc/orpc";
import { pollNativeProviderEvents } from "./native-poll";
import type { Subscription } from "./types";
const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	get: vi.fn(),
	update: vi.fn(),
	addChannel: vi.fn(),
	channels: vi.fn(),
	updateChannel: vi.fn(),
	pending: vi.fn(),
	claim: vi.fn(),
	settle: vi.fn(),
	credential: vi.fn(),
	register: vi.fn(),
	validate: vi.fn(),
	stop: vi.fn(),
	emit: vi.fn(),
	standing: vi.fn(),
	authorize: vi.fn(),
	run: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-events", () => ({
	createProviderEventSubscription: mocks.create,
	getProviderEventSubscription: mocks.get,
	updateProviderEventSubscription: mocks.update,
	addProviderEventChannel: mocks.addChannel,
	listProviderEventChannels: mocks.channels,
	updateProviderEventChannel: mocks.updateChannel,
	listPendingProviderEventDeliveries: mocks.pending,
	claimProviderEventDelivery: mocks.claim,
	settleProviderEventDelivery: mocks.settle,
}));
vi.mock("./credentials", () => ({
	resolveProviderEventCredential: mocks.credential,
}));
vi.mock("./google-calendar", () => ({
	googleCalendarAdapter: () => ({
		register: mocks.register,
		stop: mocks.stop,
		validateResource: mocks.validate,
	}),
}));
vi.mock("../personal-resource-delegation-subscription", () => ({
	resolvePersonalSubscriptionCredential: mocks.standing,
}));
vi.mock("../personal-resource-delegation-run", () => ({
	authorizePersonalResourceDelegation: mocks.authorize,
}));
vi.mock("../../rpc/routers/cognitive-skill-runs/run-start", () => ({
	skillsRunWorkflow: {},
}));
vi.mock("../../rpc/routers/kernel/internal-service-binding-context", () => ({
	buildInternalServiceBindingContext: (base: unknown) => base,
}));
vi.mock("@orpc/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@orpc/server")>()),
	createRouterClient: () => ({
		runWorkflow: mocks.run,
	}),
}));
import { dispatchProviderEventDeliveries } from "./deliveries";
import {
	recordSubscriptionFailure,
	RECONCILE_INTERVAL_MS,
} from "./subscription-failures";
import { loadSubscription } from "./subscription-status";
import {
	registerSubscription,
	renewSubscription,
	disableSubscription,
} from "./subscriptions";
const id = "11111111-1111-4111-8111-111111111111";
const context = {
	db: {},
	env: { API_URL: "https://api.test", AUTOMATION_EVENTS: { send: mocks.emit } },
} as unknown as BaseContext;
const registration = {
	providerChannelId: "provider-channel",
	resourceId: "google-resource",
	expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
let row: Subscription;
beforeEach(() => {
	vi.resetAllMocks();
	row = {
		id,
		organizationId: "org-a",
		adapter: "google_calendar",
		providerId: "google",
		connectionInstanceId: id,
		resourceKey: "selected",
		mcpAppId: null,
		eventArguments: null,
		eventCursor: null,
		mcpProtocolVersion: null,
		maxWakesPerHour: null,
		wakeWindowStartedAt: null,
		wakeWindowCount: 0,
		connectionScope: "tenant",
		personalOwnerUserId: null,
		workspaceId: null,
		workspaceResourceId: null,
		delegationId: null,
		executionToolId: null,
		resourceDelegationIds: [],
		tediId: id,
		skillId: id,
		skillRevision: 3,
		wakeConversationId: null,
		wakeOnce: false,
		deliveryMode: "push",
		status: "active",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		nextReconcileAt: new Date().toISOString(),
		lastNotificationAt: null,
		lastDispatchAt: null,
		lastError: null,
		leaseUntil: null,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
	mocks.get.mockImplementation(async () => row);
	mocks.update.mockImplementation(async (_db, _org, _id, patch) => {
		row = { ...row, ...patch };
		return [row];
	});
	mocks.credential.mockResolvedValue("vault-token");
	mocks.stop.mockResolvedValue(undefined);
	mocks.register.mockResolvedValue(registration);
	mocks.channels.mockResolvedValue([]);
});
describe("standing subscription lifecycle", () => {
	it("retires only its own channel when renewal loses its maintenance lease", async () => {
		mocks.update.mockResolvedValueOnce([]);
		mocks.channels.mockResolvedValue([
			{
				id: "new-owner-channel",
				status: "active",
				providerChannelId: "new-owner-provider",
			},
		]);
		await renewSubscription(context, row, "vault-token", "claimed-lease");
		expect(mocks.update).toHaveBeenCalledWith(
			context.db,
			"org-a",
			id,
			expect.anything(),
			"claimed-lease",
		);
		expect(mocks.stop).toHaveBeenCalledExactlyOnceWith(
			"vault-token",
			registration.providerChannelId,
			registration.resourceId,
		);
		expect(mocks.updateChannel).toHaveBeenLastCalledWith(
			context.db,
			"org-a",
			mocks.addChannel.mock.calls[0][1].id,
			{ status: "stopped" },
		);
	});
	it("persists a hash-only pending channel before provider registration and retires old channels afterward", async () => {
		mocks.channels.mockResolvedValue([
			{
				id: "old",
				status: "active",
				providerChannelId: "old-provider",
				resourceId: "old-resource",
			},
		]);
		await renewSubscription(context, row);
		expect(mocks.addChannel).toHaveBeenCalledBefore(mocks.register);
		const saved = mocks.addChannel.mock.calls[0][1];
		const callbackToken = mocks.register.mock.calls[0][3];
		expect(saved).toMatchObject({
			status: "pending",
			tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		const persistedChannel = JSON.stringify(saved);
		expect(persistedChannel).not.toContain(callbackToken);
		expect(persistedChannel).not.toContain("vault-token");
		expect(mocks.update).toHaveBeenCalledBefore(mocks.stop);
		expect(mocks.stop).toHaveBeenCalledWith(
			"vault-token",
			"old-provider",
			"old-resource",
		);
	});
	it("persists disable before provider cleanup and never re-enables on credential failure", async () => {
		mocks.credential.mockRejectedValue(new Error("private-token"));
		const result = await disableSubscription(context, "org-a", id);
		expect(result.status).toBe("disabled");
		expect(result.lastError).not.toContain("private-token");
		expect(mocks.update).toHaveBeenCalledBefore(mocks.credential);
	});
	it("stops a new registration when disabled during the network request", async () => {
		mocks.register.mockImplementationOnce(async () => {
			row = { ...row, status: "disabled" };
			return registration;
		});
		await renewSubscription(context, row);
		expect(row.status).toBe("disabled");
		expect(mocks.stop).toHaveBeenCalledExactlyOnceWith(
			"vault-token",
			registration.providerChannelId,
			registration.resourceId,
		);
		expect(mocks.updateChannel).toHaveBeenLastCalledWith(
			context.db,
			"org-a",
			mocks.addChannel.mock.calls[0][1].id,
			{ status: "stopped" },
		);
	});
	it("stops the newly created channel when consent changes during provider registration", async () => {
		mocks.credential.mockRejectedValue(new Error("Consent revoked"));
		await expect(
			renewSubscription(context, row, "prior-token"),
		).rejects.toThrow("Consent revoked");
		expect(mocks.stop).toHaveBeenCalledExactlyOnceWith(
			"prior-token",
			registration.providerChannelId,
			registration.resourceId,
		);
		expect(mocks.update).not.toHaveBeenCalled();
	});
	it("validates vault authority before recording standing automation", async () => {
		mocks.credential.mockRejectedValue(new Error("no tenant connection"));
		await expect(
			registerSubscription(context, "org-a", {
				adapter: "google_calendar",
				providerId: "google",
				connectionInstanceId: id,
				resourceKey: "selected",
				connectionScope: "tenant",
				resourceDelegationIds: [],
				tediId: id,
				skillId: id,
				skillRevision: 3,
				deliveryMode: "push",
			}),
		).rejects.toThrow("no tenant");
		expect(mocks.create).not.toHaveBeenCalled();
	});
});
describe("subscription failure handling", () => {
	const timeout = () =>
		Object.assign(new Error("Request timed out"), {
			name: "SdkError",
			code: "REQUEST_TIMEOUT",
		});
	it("keeps a subscription active through two timeouts and errors on the third", async () => {
		row = { ...row, adapter: "mcp_events" };
		await recordSubscriptionFailure(context, row, timeout());
		expect(row.status).toBe("active");
		expect(Date.parse(row.nextReconcileAt)).toBeLessThan(
			Date.now() + RECONCILE_INTERVAL_MS - 60_000,
		);
		await recordSubscriptionFailure(context, row, timeout());
		expect(row.status).toBe("active");
		await recordSubscriptionFailure(context, row, timeout());
		expect(row.status).toBe("error");
		expect(row.lastError).toMatch(/timed out/);
	});
	it.each([
		{ error: "not_in_channel", safeReason: /slack:not_in_channel/ },
		{ error: "private_upstream_detail", safeReason: /verify connection/ },
	])(
		"records a safe reason for Slack's $error reply",
		async ({ error, safeReason }) => {
			const leaseUntil = row.nextReconcileAt;
			row = {
				...row,
				adapter: "slack_channel",
				providerId: "slack",
				deliveryMode: "poll",
				eventCursor: JSON.stringify({ oldest: "1700000000.000000" }),
				leaseUntil,
			};
			const request = vi
				.fn<typeof fetch>()
				.mockResolvedValue(Response.json({ ok: false, error }));
			await pollNativeProviderEvents(
				context,
				row,
				"vault-token",
				leaseUntil,
				request,
			).catch((failure) =>
				recordSubscriptionFailure(context, row, failure, leaseUntil),
			);
			expect(row).toMatchObject({ status: "error", leaseUntil: null });
			expect(row.lastError).toMatch(safeReason);
			expect(row.lastError).not.toContain("private_upstream_detail");
		},
	);
});

describe("notification dispatch authority", () => {
	beforeEach(() => {
		mocks.claim.mockResolvedValue(true);
		mocks.settle.mockResolvedValue(true);
		mocks.pending.mockResolvedValue([
			{ id: "delivery", organizationId: "org-a", subscriptionId: id },
		]);
	});
	it.each(["disabled subscription", "revoked credential"])(
		"does not emit for a %s",
		async (reason) => {
			if (reason === "disabled subscription") row.status = "disabled";
			else mocks.credential.mockRejectedValue(new Error("revoked"));
			expect(await dispatchProviderEventDeliveries(context)).toBe(0);
			expect(mocks.emit).not.toHaveBeenCalled();
		},
	);
	it("never starts a run after consent revocation", async () => {
		row = { ...row, connectionScope: "user", personalOwnerUserId: "owner" };
		const internal = {
			...context,
			authType: "service-binding",
			headers: new Headers(),
			organizationId: "org-a",
		} as BaseContext;
		mocks.standing.mockRejectedValue(new Error("Consent revoked"));
		expect(await dispatchProviderEventDeliveries(internal)).toBe(0);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.emit).not.toHaveBeenCalled();
	});
});

it("allows only the exact admitted worker to read a personal subscription", async () => {
	row = {
		...row,
		connectionScope: "user",
		personalOwnerUserId: "owner",
		workspaceId: id,
		workspaceResourceId: id,
		delegationId: id,
		executionToolId: "reconcile_calendar_subscription",
		resourceDelegationIds: [id],
	};
	const worker = {
		...context,
		authType: "service-binding",
		tediId: id,
		organizationId: "org-a",
		headers: new Headers({
			"X-Tedix-Mcp-Tool-Id": "reconcile_calendar_subscription",
		}),
	} as BaseContext;
	mocks.authorize.mockResolvedValue({ ownerUserId: "owner" });
	await loadSubscription(worker, "org-a", id);
	expect(mocks.authorize).toHaveBeenCalledWith(
		worker,
		expect.objectContaining({
			delegationId: id,
			operation: "subscribe",
			toolId: "reconcile_calendar_subscription",
			providerResourceId: "selected",
		}),
	);
	mocks.authorize.mockRejectedValue(new Error("No admitted run"));
	await expect(loadSubscription(worker, "org-a", id)).rejects.toThrow(
		"No admitted run",
	);
});
