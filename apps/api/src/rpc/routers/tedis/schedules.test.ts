import { createRouterClient } from "@orpc/server";
import { describe, expect, test, vi } from "vite-plus/test";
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
vi.mock("@tedix/db/queries/kernel-runtime-runs", () => ({
	getKernelRuntimeRun: mocks.getRun,
}));

vi.mock("@tedix/db/queries/provider-events", async (original) => ({
	...(await original<Record<string, unknown>>()),
	listProviderEventSubscriptions: mocks.listSubscriptions,
}));
vi.mock("@tedix/db/queries/skill-schedules", () => ({
	listSkillSchedules: async () => [],
}));
vi.mock("../../../services/provider-events/subscriptions", () => ({
	registerSubscription: mocks.registerSubscription,
}));
vi.mock("./runtime-admin", () => ({
	agentAdminFetch: async () => ({ error: "timeout" }),
}));
vi.mock("./helpers", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requireTediAccess: async () => ({ id: tediId, organizationId: "org-test" }),
}));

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
	test("lists GitHub and Gmail triggers even when the schedule runtime is unreachable", async () => {
		mocks.listSubscriptions.mockResolvedValue([
			{
				id: "44444444-4444-4444-8444-444444444444",
				adapter: "github_webhook",
				providerId: "github",
				connectionInstanceId,
				resourceKey: "example/project",
				skillId,
				skillRevision: 1,
				mcpAppId: null,
				wakeOnce: false,
				wakeConversationId: null,
				eventArguments: { pullRequestOpenedOnly: true },
				status: "active",
				lastDispatchAt: null,
			},
			{
				id: "55555555-5555-4555-8555-555555555555",
				adapter: "gmail_inbox",
				providerId: "google-gmail",
				connectionInstanceId,
				resourceKey: "INBOX",
				skillId,
				skillRevision: 1,
				mcpAppId: null,
				wakeOnce: false,
				wakeConversationId: null,
				status: "active",
				lastDispatchAt: null,
			},
			{
				id: "77777777-7777-4777-8777-777777777777",
				adapter: "mcp_events",
				providerId: "mcp",
				connectionInstanceId,
				resourceKey: "thread.run_settled",
				skillId: "",
				skillRevision: 0,
				mcpAppId: "app-1",
				wakeOnce: true,
				wakeConversationId: "conv-1",
				eventArguments: { threadIds: ["t1"] },
				status: "active",
				lastDispatchAt: null,
			},
		]);
		const result = await client().list({ tediId });
		expect(mocks.listSubscriptions).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			{ tediId },
		);
		expect(result).toMatchObject({
			warning: "Runtime unreachable: timeout",
			eventTriggers: [
				{ adapter: "github_webhook", pullRequestOpenedOnly: true },
				{ adapter: "gmail_inbox", resourceKey: "INBOX", connectionInstanceId },
				{
					adapter: "mcp_events",
					mcpAppId: "app-1",
					eventArguments: { threadIds: ["t1"] },
					wakeOnce: true,
					wakeConversationId: "conv-1",
				},
			],
		});
	});

	test("rejects a tedi caller installing a trigger for a different tedi", async () => {
		await expect(
			client({
				authType: "tedi",
				tediId: "66666666-6666-4666-8666-666666666666",
				tediScopes: ["tedis:write"],
			}).create({
				event: "new_email",
				tediId,
				skillId,
				skillRevision: 1,
				connectionInstanceId,
			}),
		).rejects.toThrow("A tedi can only install its own event trigger");
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
	});

	test("lets a tedi follow named MCP event resources but never a whole feed", async () => {
		const tedi = client({
			authType: "tedi",
			tediId,
			tediScopes: ["tedis:write"],
		});
		const trigger = {
			event: "mcp_event" as const,
			tediId,
			skillId,
			skillRevision: 3,
			connectionInstanceId,
			providerId: "fictional-mcp",
			appId: "77777777-7777-4777-8777-777777777777",
			eventName: "thread.run_settled",
		};
		await expect(tedi.create({ ...trigger, arguments: {} })).rejects.toThrow();
		await expect(
			tedi.create({ ...trigger, arguments: { threadIds: [] } }),
		).rejects.toThrow();
		await expect(
			tedi.create({
				...trigger,
				arguments: { threadIds: ["thread-1"] },
				maxWakesPerHour: 31,
			}),
		).rejects.toThrow();
		expect(mocks.registerSubscription).not.toHaveBeenCalled();

		// The mocked registration returns no status row; only its input matters.
		await tedi
			.create({ ...trigger, arguments: { threadIds: ["thread-1"] } })
			.catch(() => undefined);
		expect(mocks.registerSubscription).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			expect.objectContaining({
				adapter: "mcp_events",
				providerId: "fictional-mcp",
				connectionScope: "tenant",
				deliveryMode: "poll",
				mcpEvents: {
					appId: trigger.appId,
					eventName: "thread.run_settled",
					arguments: { threadIds: ["thread-1"] },
					maxWakesPerHour: 12,
				},
			}),
		);
	});
});

describe("conversation event triggers", () => {
	test("defaults to the Home conversation of the run the edge names, never a caller's header", async () => {
		const trigger = {
			event: "mcp_event" as const,
			tediId,
			connectionInstanceId,
			providerId: "fictional-mcp",
			appId: "77777777-7777-4777-8777-777777777777",
			eventName: "thread.run_settled",
			arguments: { threadIds: ["thread-1"] },
		};
		mocks.getRun.mockResolvedValue({ conversationId: "home:chat-1" });
		const headers = new Headers({ "X-Tedix-Home-Run-Id": "home-run-1" });
		await expect(
			client({
				authType: "tedi",
				tediId,
				tediScopes: ["tedis:write"],
				headers,
			}).create(trigger),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
		mocks.registerSubscription.mockResolvedValueOnce({});
		await client({
			authType: "service-binding",
			tediId,
			tediScopes: ["tedis:write"],
			headers,
		})
			.create(trigger)
			.catch(() => undefined);
		expect(mocks.getRun).toHaveBeenCalledWith(expect.anything(), {
			id: "home-run-1",
			organizationId: "org-test",
		});
		expect(mocks.registerSubscription).toHaveBeenCalledWith(
			expect.anything(),
			"org-test",
			expect.objectContaining({ wakeConversationId: "home:chat-1" }),
		);
		mocks.registerSubscription.mockReset();
	});

	test("wakes a conversation instead of a skill, but never both or neither", async () => {
		const tedi = client({
			authType: "tedi",
			tediId,
			tediScopes: ["tedis:write"],
		});
		const trigger = {
			event: "mcp_event" as const,
			tediId,
			connectionInstanceId,
			providerId: "fictional-mcp",
			appId: "77777777-7777-4777-8777-777777777777",
			eventName: "thread.run_settled",
			arguments: { threadIds: ["thread-1"] },
		};
		await expect(tedi.create(trigger)).rejects.toThrow();
		await expect(
			tedi.create({
				...trigger,
				skillId,
				skillRevision: 1,
				conversationId: "c-1",
			}),
		).rejects.toThrow();
		expect(mocks.registerSubscription).not.toHaveBeenCalled();
		mocks.registerSubscription.mockRejectedValueOnce(
			new Error(
				"Upstream event has no argument threadId (it takes: threadIds)",
			),
		);
		await expect(
			tedi.create({ ...trigger, conversationId: "c-1", once: true }),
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
	test("maps a successful admin fetch to contract schedules", () => {
		const payload = {
			ok: true,
			tediId: "00000000-0000-0000-0000-000000000001",
			slug: "cto",
			schedules: [
				{
					id: "sched-1",
					callback: "onCronFire",
					name: "weekly-report",
					kind: "cron",
					expr: "0 8 * * 1",
					everyMs: null,
					message: "Run the weekly-report skill",
					sessionTarget: "agent:main:main",
					nextRunAtMs: 1_900_000_000_000,
					nextRunAt: "2030-03-17T17:46:40.000Z",
				},
				{
					id: "sched-2",
					callback: "onCronFire",
					name: null,
					kind: "every",
					expr: null,
					everyMs: 900_000,
					message: "poll inbox",
					sessionTarget: null,
					nextRunAtMs: null,
					nextRunAt: null,
				},
			],
		};
		const result = schedulesFromAdminFetch({
			ok: true,
			status: 200,
			json: payload,
		});
		expect(result.warning).toBeUndefined();
		expect(result.schedules).toHaveLength(2);
		expect(result.schedules[0]).toEqual({
			id: "sched-1",
			callback: "onCronFire",
			name: "weekly-report",
			kind: "cron",
			expr: "0 8 * * 1",
			everyMs: null,
			message: "Run the weekly-report skill",
			sessionTarget: "agent:main:main",
			nextRunAt: "2030-03-17T17:46:40.000Z",
		});
		expect(result.schedules[1]?.kind).toBe("every");
		expect(result.schedules[1]?.everyMs).toBe(900_000);
	});

	test("unexpected payload shapes fail soft to empty + warning", () => {
		for (const bad of [
			null,
			{},
			{ ok: false, schedules: [] },
			{ ok: true, schedules: "nope" },
			"garbage",
		]) {
			const result = parseRuntimeSchedules(bad);
			expect(result.schedules).toEqual([]);
			expect(result.warning).toBe(
				"Runtime returned an unexpected schedules payload",
			);
		}
	});

	test("skips unrecognized rows but keeps the valid ones, with a warning", () => {
		const result = parseRuntimeSchedules({
			ok: true,
			schedules: [
				{ id: "good", callback: "onCronFire", kind: "at" },
				{ id: "bad-kind", callback: "onCronFire", kind: "lunar" },
				{ callback: "onCronFire", kind: "cron" }, // no id
				null,
			],
		});
		expect(result.schedules).toHaveLength(1);
		expect(result.schedules[0]?.id).toBe("good");
		// Optional fields degrade to explicit nulls, not undefined.
		expect(result.schedules[0]?.expr).toBeNull();
		expect(result.schedules[0]?.nextRunAt).toBeNull();
		expect(result.warning).toBe("Skipped 3 unrecognized schedule rows");
	});

	test("surfaces the DO's partial-read error as a warning", () => {
		const result = parseRuntimeSchedules({
			ok: true,
			schedules: [],
			error: "getSchedules unavailable",
		});
		expect(result.schedules).toEqual([]);
		expect(result.warning).toBe("Partial read: getSchedules unavailable");
	});

	test("runtime unreachable (fetch error/timeout) → empty list + warning", () => {
		const result = schedulesFromAdminFetch({
			error: "timeout_after_10000ms",
		});
		expect(result.schedules).toEqual([]);
		expect(result.warning).toBe("Runtime unreachable: timeout_after_10000ms");
	});

	test("unreachable warning redacts internal URLs", () => {
		const result = schedulesFromAdminFetch({
			error: "fetch failed for https://cto.tedi.tedix.dev/__admin/schedules",
		});
		expect(result.warning).not.toContain("tedi.tedix.dev");
		expect(result.warning).toContain("[internal]");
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
