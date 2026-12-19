import { expect, it, vi } from "vite-plus/test";
import {
	authorizeEventCaller,
	EventAccessDeniedError,
} from "./interaction-event-auth";
import { maybeHandleInteractionEvents } from "./mcp-events-routes";
import { handleInternalSubscriptionPublish } from "./mcp-subscription-publish-route";
import type { ResolvedApp } from "./resolution-types";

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
const ORG = "10000000-0000-4000-8000-000000000001";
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

it("answers a stream authorizer outage with a retryable error and a refusal with -32024", async () => {
	const stream = () =>
		maybeHandleInteractionEvents(
			request("events/stream", {
				subscriptions: [
					{ name: "work.item.created", arguments: { organization_id: ORG } },
				],
			}),
			{ MCP_SUBSCRIPTIONS: {} } as unknown as CloudflareEnv,
			true,
			false,
			{} as ResolvedApp,
		).then((response) => response!.json());
	vi.mocked(authorizeEventCaller).mockRejectedValueOnce(
		new Error("internal API timed out"),
	);
	vi.spyOn(console, "warn").mockImplementation(() => {});
	expect(await stream()).toMatchObject({
		error: { code: -32603, data: { retryable: true, retryAfterMs: 5000 } },
	});
	vi.mocked(authorizeEventCaller).mockRejectedValueOnce(
		new EventAccessDeniedError("Current consent revoked"),
	);
	expect(await stream()).toMatchObject({ error: { code: -32024 } });
});

function replyPublish(body: Record<string, unknown>, binding: unknown) {
	return handleInternalSubscriptionPublish(
		new Request("https://mcp/__internal/subscriptions/publish", {
			method: "POST",
			headers: { "X-Service-Binding": "true" },
			body: JSON.stringify({ kind: "interaction_response", ...body }),
		}),
		{ MCP_SUBSCRIPTIONS: binding } as unknown as CloudflareEnv,
	);
}

it("answers 503 and logs when the reply publish fails after validation, but 400 for a malformed target", async () => {
	const reply = {
		organizationId: ORG,
		requestId: "20000000-0000-4000-8000-000000000002",
		responseId: "30000000-0000-4000-8000-000000000003",
		respondedAt: "2026-01-01T00:00:00.000Z",
	};
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const failing = {
			getByName: () => ({
				fetch: async () => {
					throw new Error("Durable Object reset");
				},
			}),
		};
		const response = await replyPublish(reply, failing);
		expect(response.status).toBe(503);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "mcp.interaction_reply.publish_failed",
			}),
		);
		expect(
			(await replyPublish({ ...reply, organizationId: "nope" }, failing))
				.status,
		).toBe(400);
		expect(
			(await replyPublish({ ...reply, requestId: "nope" }, failing)).status,
		).toBe(400);
	} finally {
		warn.mockRestore();
	}
});
