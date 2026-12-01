import { expect, it, vi } from "vite-plus/test";
import { maybeHandleInteractionEvents } from "./mcp-events-routes";
import type { ResolvedApp } from "./resolution";

const mocks = vi.hoisted(() => ({
	listUpstreamProviderEvents: vi.fn(async () => ({
		events: [
			{
				name: "vendor.alert.issue",
				appId: "app-1",
				subscriptionId: "sub-1",
			},
		],
	})),
}));
vi.mock("./interaction-event-auth", async (importOriginal) => ({
	...(await importOriginal<typeof import("./interaction-event-auth")>()),
	authorizeEventCaller: vi.fn(
		async (
			_env: CloudflareEnv,
			credential: { organizationId: string },
			requiredScopes: readonly string[],
		) => {
			if (!requiredScopes.includes("mcp:apps.read"))
				throw new Error("Event read consent required");
			return {
				client: {
					mcpEvents: {
						listUpstreamProviderEvents: mocks.listUpstreamProviderEvents,
					},
				},
				organizationId: credential.organizationId,
				owner: "user-1",
				expiresAt: Date.now() + 60_000,
			};
		},
	),
}));
const ORG = "10000000-0000-4000-8000-000000000001",
	REQUEST = "20000000-0000-4000-8000-000000000002";
function request(
	method: string,
	params: Record<string, unknown> = {},
	headerMethod = method,
) {
	return new Request("https://plugin.example/mcp", {
		method: "POST",
		headers: {
			Authorization: "Bearer synthetic-only",
			"Content-Type": "application/json",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": headerMethod,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}
it("stays absent until explicitly enabled", async () => {
	expect(
		await maybeHandleInteractionEvents(
			request("events/list"),
			{} as CloudflareEnv,
			false,
		),
	).toBeNull();
});
it("lists the reply webhook event and the org-scoped poll events", async () => {
	const response = await maybeHandleInteractionEvents(
		request("events/list"),
		{} as CloudflareEnv,
		true,
	);
	expect(await response!.json()).toMatchObject({
		result: {
			events: [
				{
					name: "lane.requested",
					delivery: ["poll", "stream"],
					inputSchema: { required: ["organization_id"] },
				},
				{
					name: "home.run.finished",
					delivery: ["poll", "stream"],
					inputSchema: { required: ["organization_id"] },
				},
				{
					name: "work.interaction.responded",
					delivery: ["webhook", "poll", "stream"],
					inputSchema: { required: ["organization_id"] },
				},
				{
					name: "work.item.state_changed",
					delivery: ["poll", "stream"],
					inputSchema: { required: ["organization_id"] },
				},
				{ name: "work.item.created", delivery: ["poll", "stream"] },
				{ name: "work.item.assigned", delivery: ["poll", "stream"] },
				{ name: "work.item.closed", delivery: ["poll", "stream"] },
				{ name: "work.approval.requested", delivery: ["poll", "stream"] },
				{ name: "work.item.commented", delivery: ["poll", "stream"] },
				{ name: "work.interaction.requested", delivery: ["poll", "stream"] },
				{ name: "skill.run.failed", delivery: ["poll", "stream"] },
			],
		},
	});
});
it("advertises webhook delivery for ledger events only when the app opts in", async () => {
	const response = await maybeHandleInteractionEvents(
		request("events/list"),
		{} as CloudflareEnv,
		true,
		true,
	);
	const { result } = (await response!.json()) as {
		result: { events: Array<{ name: string; delivery: string[] }> };
	};
	expect(
		Object.fromEntries(result.events.map((e) => [e.name, e.delivery])),
	).toEqual({
		"lane.requested": ["poll", "stream"],
		"home.run.finished": ["poll", "webhook", "stream"],
		"work.interaction.responded": ["webhook", "poll", "stream"],
		"work.item.state_changed": ["poll", "webhook", "stream"],
		"work.item.created": ["poll", "webhook", "stream"],
		"work.item.assigned": ["poll", "webhook", "stream"],
		"work.item.closed": ["poll", "webhook", "stream"],
		"work.approval.requested": ["poll", "webhook", "stream"],
		"work.item.commented": ["poll", "webhook", "stream"],
		"work.interaction.requested": ["poll", "webhook", "stream"],
		"skill.run.failed": ["poll", "webhook", "stream"],
	});
	const subscribe = await maybeHandleInteractionEvents(
		new Request("https://plugin.example/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "events/subscribe",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "events/subscribe",
				params: {
					name: "work.item.state_changed",
					arguments: { organization_id: ORG },
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
		{} as CloudflareEnv,
		true,
		true,
	);
	expect(await subscribe!.json()).toMatchObject({ error: { code: -32024 } });
});
it("answers a delivery mode the event does not offer with Unsupported", async () => {
	const poll = await maybeHandleInteractionEvents(
		request("events/poll", {
			name: "work.interaction.responded",
			arguments: { organization_id: ORG, responder_type: "system" },
			cursor: null,
		}),
		{} as CloudflareEnv,
		true,
	);
	expect(await poll!.json()).toMatchObject({
		error: { code: -32602 },
	});
	const subscribe = await maybeHandleInteractionEvents(
		request("events/subscribe", {
			name: "work.item.state_changed",
			arguments: { organization_id: ORG },
		}),
		{} as CloudflareEnv,
		true,
	);
	expect(await subscribe!.json()).toMatchObject({
		error: { code: -32026, data: { value: "webhook" } },
	});
});
it("rejects mismatched headers before subscribing", async () => {
	const response = await maybeHandleInteractionEvents(
		request("events/list", {}, "tools/call"),
		{} as CloudflareEnv,
		true,
	);
	expect(await response!.json()).toMatchObject({ error: { code: -32020 } });
});
it("shards by org and request and forwards only original bearer for revalidation", async () => {
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const input = JSON.parse(init.body as string);
		expect(input.credential).toEqual({
			authorization: "Bearer synthetic-only",
			mcpUrl: "https://plugin.example/mcp",
			organizationId: ORG,
			requestId: REQUEST,
		});
		return Response.json({
			id: "sub_fixture",
			refreshBefore: "2026-10-05T12:00:00Z",
			truncated: false,
			cursor: null,
		});
	});
	const idFromName = vi.fn((name: string) => name);
	const env = {
		MCP_SUBSCRIPTIONS: { idFromName, get: () => ({ fetch }) },
	} as unknown as CloudflareEnv;
	const response = await maybeHandleInteractionEvents(
		request("events/subscribe", {
			arguments: { organization_id: ORG, request_id: REQUEST },
		}),
		env,
		true,
	);
	expect(idFromName).toHaveBeenCalledWith(`events:${ORG}:${REQUEST}`);
	expect(await response!.json()).toMatchObject({
		result: {
			id: "sub_fixture",
			refreshBefore: "2026-10-05T12:00:00Z",
			truncated: false,
		},
	});
});
it("rejects an unscoped unsubscribe ID", async () => {
	const response = await maybeHandleInteractionEvents(
		request("events/unsubscribe", { subscriptionId: "sub_unknown" }),
		{} as CloudflareEnv,
		true,
	);
	expect(await response!.json()).toMatchObject({ error: { code: -32602 } });
});

it.each(["events/subscribe", "events/unsubscribe"])(
	"keeps %s on the exact-request path with webhook opt-in",
	async (method) => {
		const fetch = vi.fn(async () => Response.json({ id: "sub_reply" }));
		const env = {
			MCP_SUBSCRIPTIONS: {
				idFromName: (name: string) => name,
				get: () => ({ fetch }),
			},
		} as unknown as CloudflareEnv;
		const response = await maybeHandleInteractionEvents(
			request(method, {
				name: "work.interaction.responded",
				arguments: { organization_id: ORG, request_id: REQUEST },
			}),
			env,
			true,
			true,
		);
		expect(await response!.json()).toMatchObject({
			result: { id: "sub_reply" },
		});
		expect(fetch).toHaveBeenCalledOnce();
		const invalid = await maybeHandleInteractionEvents(
			request(method, {
				name: "work.interaction.responded",
				arguments: { organization_id: ORG },
			}),
			env,
			true,
			true,
		);
		expect(await invalid!.json()).toMatchObject({ error: { code: -32602 } });
		expect(fetch).toHaveBeenCalledOnce();
	},
);

it("answers events/stream validation errors before any stream opens", async () => {
	const resolvedApp = {
		app: { id: "app-1", organizationId: ORG },
		metadata: { mcpConfig: { interactionEvents: true } },
	} as unknown as ResolvedApp;
	// No subscription binding: the method is absent, answered as method-not-found.
	const missing = await maybeHandleInteractionEvents(
		request("events/stream", {
			subscriptions: [
				{
					name: "work.item.commented",
					arguments: { organization_id: ORG },
					cursor: null,
				},
			],
		}),
		{} as CloudflareEnv,
		true,
		false,
		resolvedApp,
	);
	expect(missing!.status).toBe(404);
	expect(await missing!.json()).toMatchObject({ error: { code: -32601 } });
	const env = {
		MCP_SUBSCRIPTIONS: {
			idFromName: (name: string) => name,
			get: () => ({ fetch: vi.fn() }),
		},
	} as unknown as CloudflareEnv;
	const stream = (subscriptions: unknown) =>
		maybeHandleInteractionEvents(
			request("events/stream", { subscriptions }),
			env,
			true,
			false,
			resolvedApp,
		);
	expect(await (await stream(undefined))!.json()).toMatchObject({
		error: { code: -32602 },
	});
	expect(await (await stream([]))!.json()).toMatchObject({
		error: { code: -32602 },
	});
	expect(
		await (await stream([
			{
				name: "not.an.event",
				arguments: { organization_id: ORG },
				cursor: null,
			},
		]))!.json(),
	).toMatchObject({ error: { code: -32023 } });
	expect(
		await (await stream([
			{
				name: "work.item.commented",
				arguments: { organization_id: ORG },
				cursor: "not-a-ledger-cursor",
			},
		]))!.json(),
	).toMatchObject({ error: { code: -32602 } });
	// A well-formed request still needs a live grant; synthetic credentials
	// resolve no app and answer unauthorized instead of opening a stream.
	expect(
		await (await stream([
			{
				name: "work.item.commented",
				arguments: { organization_id: ORG },
				cursor: null,
			},
		]))!.json(),
	).toMatchObject({ error: { code: -32024 } });
});

it("appends the organization's upstream events to events/list, marked untrusted and poll-only", async () => {
	const response = await maybeHandleInteractionEvents(
		request("events/list", { organization_id: ORG }),
		{} as CloudflareEnv,
		true,
	);
	const { result } = (await response!.json()) as {
		result: {
			events: Array<{ name: string; trust?: string; source?: string }>;
		};
	};
	expect(result.events.at(-1)).toMatchObject({
		name: "vendor.alert.issue",
		delivery: ["poll"],
		trust: "untrusted",
		source: "mcp_events",
		appId: "app-1",
		inputSchema: { required: ["organization_id"] },
	});
	expect(mocks.listUpstreamProviderEvents).toHaveBeenCalled();
});

it("requires the caller's grant before listing an organization's upstream events", async () => {
	const response = await maybeHandleInteractionEvents(
		new Request("https://plugin.example/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "events/list",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "events/list",
				params: {
					organization_id: ORG,
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		}),
		{} as CloudflareEnv,
		true,
	);
	expect(await response!.json()).toMatchObject({ error: { code: -32024 } });
	const malformed = await maybeHandleInteractionEvents(
		request("events/list", { organization_id: "not-a-uuid" }),
		{} as CloudflareEnv,
		true,
	);
	expect(await malformed!.json()).toMatchObject({ error: { code: -32602 } });
});
