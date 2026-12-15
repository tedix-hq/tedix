import { describe, expect, it } from "vite-plus/test";
import { enforceMcpAccess } from "./mcp-access";

function unauthenticated(
	mcpConfig: Record<string, unknown>,
	body?: Record<string, unknown>,
) {
	return enforceMcpAccess({
		request: new Request("https://gateway.example.test/mcp", {
			method: "POST",
			...(body
				? {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(body),
					}
				: {}),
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
					...mcpConfig,
				},
			},
			tools: [],
		} as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
		env: {} as CloudflareEnv,
		oauthJwtPayload: null,
		isDev: false,
	});
}

describe("unauthenticated MCP challenge", () => {
	it("points at the protected-resource metadata a gateway serves without tool scopes", async () => {
		const denial = await unauthenticated({
			protectedResourceMetadata: { scopes_supported: ["mcp:work.read"] },
		});
		expect(denial?.response.status).toBe(401);
		expect(denial?.response.headers.get("WWW-Authenticate")).toBe(
			'Bearer resource_metadata="https://gateway.example.test/.well-known/oauth-protected-resource"',
		);
	});

	it("accepts an anonymous notification without a challenge, but not a request", async () => {
		const notification = await unauthenticated(
			{},
			{ jsonrpc: "2.0", method: "notifications/roots/list_changed" },
		);
		expect(notification?.response.status).toBe(202);
		expect(notification?.reason).toBeNull();
		const request = await unauthenticated(
			{},
			{ jsonrpc: "2.0", id: 1, method: "notifications/roots/list_changed" },
		);
		expect(request?.response.status).toBe(401);
		expect(request?.reason).toBe("authentication_required");
	});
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
		const body = (await denial?.response.json()) as {
			id?: number;
			result?: {
				isError?: boolean;
				content?: { text?: string }[];
				structuredContent?: unknown;
				_meta?: Record<string, string[]>;
			};
		};
		expect(body.id).toBe(7);
		expect(body.result?.isError).toBe(true);
		expect(body.result?.structuredContent).toEqual({
			error: "insufficient_scope",
			message:
				"Access requires additional permissions. Missing scopes: mcp:work.write.",
			required_scopes: ["mcp:work.write"],
			missing_scopes: ["mcp:work.write"],
			hint: 'Allow the "mcp:work.write" permission when reconnecting.',
		});
		expect(body.result?.content?.[0]?.text).toContain(
			'Allow the "mcp:work.write" permission when reconnecting.',
		);
		expect(body.result?._meta?.["mcp/www_authenticate"]?.[0]).toContain(
			'scope="mcp:work.read mcp:work.write"',
		);
		expect(denial?.response.headers.get("WWW-Authenticate")).toContain(
			'error="insufficient_scope"',
		);
	});
});
