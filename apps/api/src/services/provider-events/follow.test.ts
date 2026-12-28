import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../rpc/orpc";

const mocks = vi.hoisted(() => ({
	apps: new Map<string, Record<string, unknown>>(),
	subscriptions: vi.fn(),
	register: vi.fn(),
	disable: vi.fn(),
	openChat: vi.fn(),
	provider: {
		appId: "vendor-oauth",
		name: "Vendor",
		availableScopes: ["runs:read"],
		mcpServerUrl: "https://vendor.example/mcp" as string | undefined,
	},
}));
vi.mock("@tedix/db/queries/app-reference-maintenance", () => ({
	isAppSlugTaken: async () => false,
	listAppsReferencingConnectionProvider: async () =>
		[...mocks.apps.values()].map(({ id }) => ({
			id,
			connectionProviderId: "vendor-oauth",
		})),
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	createAppWithId: async (_db: unknown, app: { id: string }) => {
		mocks.apps.set(app.id, app);
		return app;
	},
	getAppByIdForOrganization: async (_db: unknown, id: string) =>
		mocks.apps.get(id),
}));
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolsByAppId: async () => [],
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: async () => ({ slug: "acme" }),
}));
vi.mock("@tedix/db/queries/provider-events", () => ({
	listProviderEventSubscriptions: mocks.subscriptions,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: async (_db: unknown, id: string) => ({
		id,
		name: "Ada",
		status: id === "paused" ? "paused" : "active",
		runtimeState: "standby",
	}),
}));
vi.mock("../../kernel/context-cache", () => ({
	invalidateKernelContextCache: () => {},
}));
vi.mock("../../rpc/routers/connections/provider-read", () => ({
	readConnectionProviders: async () => ({ data: [mocks.provider] }),
}));
vi.mock("../../rpc/routers/catalog/tenant-mcp-binding", () => ({
	verifyTenantMcpBinding: async (
		_context: unknown,
		app: { id: string },
		organizationId: string,
		endpoint: string,
		providerId: string,
	) => ({ sourceAppId: app.id, organizationId, endpoint, providerId }),
}));
vi.mock("../person-chat", () => ({
	newPrivateChat: async () => ({
		conversationId: "ws:mine:chat",
		open: mocks.openChat,
	}),
}));
vi.mock("./subscription-status", () => ({
	statusProjection: (row: unknown) => row,
}));
vi.mock("./subscriptions", () => ({
	registerSubscription: mocks.register,
	disableSubscription: mocks.disable,
}));
import { ensureEventSourceApp, followProviderEvent } from "./follow";

const context = {
	organizationId: "org-a",
	authType: "user",
	user: { sub: "person" },
	db: {},
	env: {},
} as BaseContext;
const input = {
	providerId: "vendor-oauth",
	connectionInstanceId: "11111111-1111-4111-8111-111111111111",
	eventName: "run.ended",
	tediId: "ada",
};
const trigger = (id: string, overrides = {}) => ({
	id,
	adapter: "mcp_events",
	providerId: "vendor-oauth",
	resourceKey: "run.ended",
	status: "active",
	eventArguments: {},
	...overrides,
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.apps.clear();
	mocks.provider.mcpServerUrl = "https://vendor.example/mcp";
	mocks.subscriptions.mockResolvedValue([]);
	mocks.register.mockResolvedValue({ id: "new", status: "active" });
});

it("binds one app to the server the sign-in belongs to and reuses it", async () => {
	const first = await ensureEventSourceApp(context, "vendor-oauth");
	expect(await ensureEventSourceApp(context, "vendor-oauth")).toEqual(first);
	expect(mocks.apps.size).toBe(1);

	// An app bound to another server of this provider is no source for this one.
	mocks.provider.mcpServerUrl = "https://moved.example/mcp";
	expect((await ensureEventSourceApp(context, "vendor-oauth")).appId).not.toBe(
		first.appId,
	);

	mocks.provider.mcpServerUrl = undefined;
	await expect(
		ensureEventSourceApp(context, "vendor-oauth"),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("replaces the earlier follower of the whole feed and leaves other watches", async () => {
	mocks.subscriptions.mockResolvedValue([
		trigger("earlier"),
		trigger("one-thread", { eventArguments: { threadIds: ["t"] } }),
		trigger("one-time", { wakeOnce: true }),
		trigger("other-event", { resourceKey: "run.started" }),
	]);
	await followProviderEvent(context, input);
	expect(mocks.register.mock.calls[0]?.[2]).toMatchObject({
		tediId: "ada",
		wakeConversationId: "ws:mine:chat",
		connectionInstanceId: input.connectionInstanceId,
		mcpEvents: { eventName: "run.ended", arguments: {}, maxWakesPerHour: 12 },
	});
	expect(mocks.disable.mock.calls.map((call) => call[2])).toEqual(["earlier"]);
});

it("keeps the earlier follower when the new one cannot start", async () => {
	mocks.subscriptions.mockResolvedValue([trigger("earlier")]);
	mocks.register.mockRejectedValueOnce(
		new Error("Upstream MCP app does not list this event"),
	);
	await expect(followProviderEvent(context, input)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	mocks.register.mockResolvedValueOnce({ id: "new", status: "error" });
	await expect(followProviderEvent(context, input)).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	expect(mocks.disable.mock.calls.map((call) => call[2])).toEqual(["new"]);
	await expect(
		followProviderEvent(context, { ...input, tediId: "paused" }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.openChat).not.toHaveBeenCalled();

	mocks.openChat.mockRejectedValueOnce(new Error("Workspace unavailable"));
	await expect(followProviderEvent(context, input)).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	expect(mocks.disable.mock.calls.map((call) => call[2])).toEqual([
		"new",
		"new",
	]);
});
