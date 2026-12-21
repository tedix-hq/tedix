import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	createEventTriggerProcedure,
	listSchedulesProcedure,
	parseRuntimeSchedules,
	schedulesFromAdminFetch,
} from "./schedules";

const tediId = "11111111-1111-4111-8111-111111111111";
const skillId = "22222222-2222-4222-8222-222222222222";
const connectionInstanceId = "33333333-3333-4333-8333-333333333333";
const mocks = vi.hoisted(() => ({
	listSubscriptions: vi.fn(),
	registerSubscription: vi.fn(),
	getRun: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: mocks.getRun,
}));

vi.mock("@tedix/db/queries/provider-events", async (original) => ({
	...(await original<Record<string, unknown>>()),
	listProviderEventSubscriptions: mocks.listSubscriptions,
}));
const eventApp = {
	id: "77777777-7777-4777-8777-777777777777",
	slug: "fictional-mcp",
	connectionProviderId: "fictional-mcp",
};
const mcpTrigger = {
	event: "mcp_event" as const,
	tediId,
	connectionInstanceId,
	providerId: eventApp.connectionProviderId,
	appId: eventApp.id,
	eventName: "thread.run_settled",
	arguments: { threadIds: ["thread-1"] },
};
const tediCaller = {
	authType: "tedi",
	tediId,
	tediScopes: ["tedis:write"],
} satisfies Partial<BaseContext>;

vi.mock("@tedix/db/queries/app-reference-maintenance", () => ({
	listAppsReferencingConnectionProvider: async () => [eventApp],
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: async (_db: unknown, id: string) =>
		id === eventApp.id ? { ...eventApp, metadata: {} } : undefined,
}));
vi.mock("@tedix/db/queries/skill-schedules/reads", () => ({
	listSkillSchedules: async () => [],
}));
vi.mock("../../../services/provider-events/subscriptions", () => ({
	registerSubscription: mocks.registerSubscription,
}));
vi.mock("./runtime-admin", () => ({
	agentAdminFetch: async () => ({
		error: "fetch failed for https://internal.tedi.tedix.dev/__admin/schedules",
	}),
}));
vi.mock("./helpers", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requireTediAccess: async () => ({ id: tediId, organizationId: "org-test" }),
}));

beforeEach(() => {
	vi.resetAllMocks();
	const timestamp = "2026-01-01T00:00:00.000Z";
	mocks.registerSubscription.mockResolvedValue({
		id: "55555555-5555-4555-8555-555555555555",
		organizationId: "org-test",
		adapter: "mcp_events",
		providerId: mcpTrigger.providerId,
		connectionInstanceId,
		resourceKey: mcpTrigger.eventName,
		mcpAppId: eventApp.id,
		maxWakesPerHour: 12,
		wakeWindowStartedAt: null,
		wakeWindowCount: 0,
		connectionScope: "tenant",
		personalOwnerUserId: null,
		workspaceId: null,
		workspaceResourceId: null,
		delegationId: null,
		executionToolId: null,
		resourceDelegationIds: [],
		tediId,
		skillId: "",
		skillRevision: 0,
		deliveryMode: "poll",
		status: "active",
		expiresAt: null,
		nextReconcileAt: timestamp,
		lastNotificationAt: null,
		lastDispatchAt: null,
		lastError: null,
		createdAt: timestamp,
		updatedAt: timestamp,
	});
});

function client(contextOverrides: Partial<BaseContext> = {}) {
	const context = {
		authType: "user",
		organizationId: "org-test",
		userRole: "owner",
		db: {},
		env: {},
		headers: new Headers(),
		user: { sub: "operator", permissions: [], roles: [] },
		...contextOverrides,
	} as unknown as BaseContext;
	return createRouterClient(
		{
			create: createEventTriggerProcedure,
			list: listSchedulesProcedure,
		},
		{ context },
	);
}

describe("event triggers", () => {
	test("keeps event filters visible when the schedule runtime is unreachable", async () => {
		const activeSubscription = {
			connectionInstanceId,
			status: "active",
			lastDispatchAt: null,
		};
		mocks.listSubscriptions.mockResolvedValue([
			{
				...activeSubscription,
				id: "44444444-4444-4444-8444-444444444444",
				adapter: "github_webhook",
				providerId: "github",
				resourceKey: "example/project",
				skillId,
				skillRevision: 1,
				mcpAppId: null,
				wakeOnce: false,
				wakeConversationId: null,
				eventArguments: { pullRequestOpenedOnly: true },
			},
			{
				...activeSubscription,
				id: "77777777-7777-4777-8777-777777777777",
				adapter: "mcp_events",
				providerId: "mcp",
				resourceKey: "thread.run_settled",
				skillId: "",
				skillRevision: 0,
				mcpAppId: "app-1",
				wakeOnce: true,
				wakeConversationId: "conv-1",
				eventArguments: { threadIds: ["t1"] },
			},
		]);
		const result = await client().list({ tediId });
		expect(mocks.listSubscriptions).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			{ tediId },
		);
		expect(result).toMatchObject({
			schedules: [],
			warning: expect.stringMatching(/^Runtime unreachable:.*\[internal\]/),
			eventTriggers: [
				{ adapter: "github_webhook", pullRequestOpenedOnly: true },
				{
					adapter: "mcp_events",
					eventArguments: { threadIds: ["t1"] },
					wakeOnce: true,
					wakeConversationId: "conv-1",
				},
			],
		});
		expect(result.warning).not.toContain("tedi.tedix.dev");
	});

	test("rejects a tedi caller installing a trigger for a different tedi", async () => {
		await expect(
			client({
				...tediCaller,
				tediId: "66666666-6666-4666-8666-666666666666",
			}).create({
				event: "new_email",
				tediId,
				skillId,
				skillRevision: 1,
				connectionInstanceId,
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("its own event trigger"),
		});
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
	});

	test("lets a tedi follow named MCP event resources but never a whole feed", async () => {
		const tedi = client(tediCaller);
		const trigger = { ...mcpTrigger, skillId, skillRevision: 3 };
		await expect(
			tedi.create({ ...trigger, arguments: { threadIds: [] } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			tedi.create({
				...trigger,
				maxWakesPerHour: 31,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.registerSubscription).not.toHaveBeenCalled();

		await tedi.create(trigger);
		expect(mocks.registerSubscription).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			expect.objectContaining({
				connectionScope: "tenant",
				mcpEvents: expect.objectContaining({
					arguments: { threadIds: ["thread-1"] },
					maxWakesPerHour: 12,
				}),
			}),
		);
	});
});

describe("conversation event triggers", () => {
	test("names the usable app when a trigger picks one that cannot send events", async () => {
		await expect(
			client(tediCaller).create({
				...mcpTrigger,
				appId: "88888888-8888-4888-8888-888888888888",
				conversationId: "home:c-1",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining(eventApp.id),
		});
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
	});

	test("defaults to the Home conversation of the run the edge names, never a caller's header", async () => {
		const trigger = {
			...mcpTrigger,
			followUntil: { field: "type", equals: "run.finished" },
		};
		mocks.getRun.mockResolvedValueOnce({ conversationId: "home:chat-1" });
		const headers = new Headers({ "X-Tedix-Home-Run-Id": "home-run-1" });
		await expect(
			client({ ...tediCaller, headers }).create(trigger),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.getRun).not.toHaveBeenCalled();
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
		await client({
			...tediCaller,
			authType: "service-binding",
			headers,
		}).create(trigger);
		expect(mocks.getRun).toHaveBeenCalledWith(expect.anything(), {
			id: "home-run-1",
			organizationId: "org-test",
		});
		expect(mocks.registerSubscription).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			expect.objectContaining({
				wakeConversationId: "home:chat-1",
				followUntil: trigger.followUntil,
				wakeOnce: false,
			}),
		);
	});

	test("rejects mixed wake targets and explains upstream registration refusals", async () => {
		const tedi = client(tediCaller);
		await expect(
			tedi.create({
				...mcpTrigger,
				skillId,
				skillRevision: 1,
				conversationId: "c-1",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
		mocks.registerSubscription.mockRejectedValueOnce(
			new Error(
				"Upstream event has no argument threadId (it takes: threadIds)",
			),
		);
		await expect(
			tedi.create({ ...mcpTrigger, conversationId: "c-1", once: true }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("it takes: threadIds"),
		});
		expect(mocks.registerSubscription).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			expect.objectContaining({
				skillId: undefined,
				wakeConversationId: "c-1",
				wakeOnce: true,
			}),
		);
	});
});

describe("runtime schedules", () => {
	test("unexpected payload shapes fail soft to empty + warning", () => {
		for (const bad of [
			{ ok: false, schedules: [] },
			{ ok: true, schedules: "nope" },
		]) {
			expect(parseRuntimeSchedules(bad)).toEqual({
				schedules: [],
				warning: "Runtime returned an unexpected schedules payload",
			});
		}
	});

	test("keeps valid cron rows and warns about partial reads and skipped rows", () => {
		const cron = {
			id: "good",
			callback: "onCronFire",
			kind: "cron",
			expr: "0 7 * * *",
		};
		const result = parseRuntimeSchedules({
			ok: true,
			error: "getSchedules unavailable",
			schedules: [
				cron,
				{ id: "bad-kind", callback: "onCronFire", kind: "lunar" },
				{ callback: "onCronFire", kind: "cron" },
			],
		});
		expect(result).toMatchObject({
			schedules: [
				{ id: cron.id, kind: "cron", expr: cron.expr, nextRunAt: null },
			],
			warning:
				"Partial read: getSchedules unavailable; Skipped 2 unrecognized schedule rows",
		});
	});

	test("non-2xx runtime response → empty list + status warning", () => {
		const result = schedulesFromAdminFetch({
			ok: false,
			status: 503,
			json: { error: "Service Unavailable" },
		});
		expect(result.schedules).toEqual([]);
		expect(result.warning).toBe("Runtime returned status 503");
	});
});
