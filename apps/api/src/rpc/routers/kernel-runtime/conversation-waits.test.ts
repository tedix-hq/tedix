import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	getSubscription: vi.fn(),
	listSubscriptions: vi.fn(),
	disable: vi.fn(),
}));
vi.mock("../kernel/kernel-event-rows", async (importOriginal) => ({
	...(await importOriginal<typeof import("../kernel/kernel-event-rows")>()),
	ensureHomeConversationAccess: mocks.access,
}));
vi.mock("@tedix/db/queries/provider-events", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/provider-events")
	>()),
	getProviderEventSubscription: mocks.getSubscription,
	listConversationWakeSubscriptions: mocks.listSubscriptions,
}));
vi.mock("../../../services/provider-events/subscriptions", () => ({
	disableSubscription: mocks.disable,
}));

import { kernelRuntimeContractRouter } from "../kernel-runtime";

const ORG_ID = "org-fictional";

function client() {
	const context = {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
		url: new URL("https://api.tedix.test/rpc/kernel-runtime"),
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(kernelRuntimeContractRouter, { context });
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.access.mockResolvedValue(undefined);
});

it("reports the check-in deadline only for an undelivered one-time poll trigger", async () => {
	const row = {
		id: "sub-1",
		tediId: "tedi-1",
		providerId: "provider",
		eventName: "settled",
		appName: "Test App",
		createdAt: "2026-01-01T23:40:00.000Z",
		adapter: "mcp_events",
		deliveryMode: "poll",
		wakeConversationId: "home:fictional",
		wakeOnce: true,
		lastDispatchAt: null,
	};
	mocks.listSubscriptions.mockResolvedValueOnce([
		row,
		{ ...row, id: "sub-2", deliveryMode: "push" },
		{ ...row, id: "sub-3", lastDispatchAt: "2026-01-01T23:45:00.000Z" },
	]);
	const { waits } = await client().listConversationWaits({
		conversationId: "home:fictional",
	});
	expect(waits.map((wait) => wait.checkInAt)).toEqual([
		"2026-01-02T00:40:00.000Z",
		null,
		null,
	]);
});

describe("stopConversationWait", () => {
	it("stops only a trigger that wakes the named conversation", async () => {
		mocks.getSubscription.mockResolvedValueOnce({
			id: "sub-1",
			wakeConversationId: "home:other",
			status: "active",
		});
		await expect(
			client().stopConversationWait({
				conversationId: "home:fictional",
				subscriptionId: "sub-1",
			}),
		).rejects.toThrow("Wait not found");
		expect(mocks.disable).not.toHaveBeenCalled();

		mocks.getSubscription.mockResolvedValueOnce({
			id: "sub-2",
			wakeConversationId: "home:fictional",
			status: "active",
		});
		await expect(
			client().stopConversationWait({
				conversationId: "home:fictional",
				subscriptionId: "sub-2",
			}),
		).resolves.toEqual({ stopped: true });
		expect(mocks.access).toHaveBeenCalledWith(expect.anything(), {
			conversationId: "home:fictional",
			organizationId: ORG_ID,
			required: "edit",
		});
		expect(mocks.getSubscription).toHaveBeenCalledWith({}, ORG_ID, "sub-2");
		expect(mocks.disable).toHaveBeenCalledWith(
			expect.anything(),
			ORG_ID,
			"sub-2",
		);
	});
});
