import { expect, it, vi } from "vite-plus/test";
import { maybeHandleInteractionEvents } from "./mcp-events-routes";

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
