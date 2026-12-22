import { describe, expect, it } from "vite-plus/test";
import { enforceMcpAccess } from "./mcp-access";

function unauthenticated(body: Record<string, unknown>) {
	return enforceMcpAccess({
		request: new Request("https://gateway.example.test/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		hostname: "gateway.example.test",
		resolvedApp: {
			app: {
				id: "gateway",
				name: "Example",
				slug: "example",
				domain: null,
				organizationId: "org_example",
			},
			metadata: {
				mcpConfig: {
					authMode: "authenticated" as const,
					capabilities: [],
					enforcePolicies: false,
					protectedResourceMetadata: { scopes_supported: ["mcp:work.read"] },
				},
			},
			tools: [],
		} as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
		env: {} as CloudflareEnv,
		oauthJwtPayload: null,
		isDev: false,
	});
}

it("accepts an anonymous notification but challenges a request with gateway metadata even without tool scopes", async () => {
	const message = {
		jsonrpc: "2.0",
		method: "notifications/roots/list_changed",
	};
	const notification = await unauthenticated(message);
	expect(notification?.response.status).toBe(202);
	expect(notification?.response.headers.has("WWW-Authenticate")).toBe(false);
	expect(notification?.reason).toBeNull();

	const request = await unauthenticated({ ...message, id: 1 });
	expect(request?.response.status).toBe(401);
	expect(request?.reason).toBe("authentication_required");
	expect(request?.response.headers.get("WWW-Authenticate")).toBe(
		'Bearer resource_metadata="https://gateway.example.test/.well-known/oauth-protected-resource"',
	);
});

function scopedCall(headers: Record<string, string>) {
	return enforceMcpAccess({
		request: new Request("https://gateway.example.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-tedix-auth-type": "tedi",
				"x-tedix-auth-scopes": "mcp:work.read",
				...headers,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: { name: "admin_only", arguments: {} },
			}),
		}),
		hostname: "gateway.example.test",
		resolvedApp: {
			app: {
				id: "gateway",
				name: "Example",
				slug: "example",
				domain: null,
				organizationId: "org_example",
			},
			metadata: {
				mcpConfig: {
					authMode: "hybrid" as const,
					capabilities: [],
					enforcePolicies: false,
					toolScopes: { admin_only: ["mcp:work.write"] },
				},
			},
			tools: [],
		} as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
		env: {} as CloudflareEnv,
		oauthJwtPayload: null,
		isDev: false,
	});
}

describe("authenticated insufficient_scope challenge", () => {
	it("answers Codex/ChatGPT clients with a 200 tool result carrying _meta", async () => {
		const denial = await scopedCall({
			"x-tedix-auth-client-id": "https://chatgpt.com/oauth/codex/client.json",
		});
		expect(denial?.reason).toBe("insufficient_scope");
		expect(denial?.response.status).toBe(200);
		expect(await denial?.response.json()).toMatchObject({
			id: 7,
			result: {
				isError: true,
				structuredContent: {
					error: "insufficient_scope",
					required_scopes: ["mcp:work.write"],
					missing_scopes: ["mcp:work.write"],
				},
				content: [{ text: expect.stringContaining("mcp:work.write") }],
				_meta: {
					"mcp/www_authenticate": [
						expect.stringContaining('scope="mcp:work.read mcp:work.write"'),
					],
				},
			},
		});
		expect(denial?.response.headers.get("WWW-Authenticate")).toContain(
			'error="insufficient_scope"',
		);
	});
});
