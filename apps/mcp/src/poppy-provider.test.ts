import { afterEach, expect, it, vi } from "vite-plus/test";
import { checkSignedOutPersonalAgentSession } from "./personal-agent-session";
import { extractCallerIdentity } from "./mcp/caller-identity-headers";
import { ToolHandler } from "./mcp/handler";
import type { ToolExecutionContext } from "./mcp/handler-types";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";

afterEach(() => vi.unstubAllGlobals());

it("checks each Poppy request before a signed-out agent receives connected provider results", async () => {
	const appId = "20000000-0000-4000-8000-000000000001";
	const organizationId = "10000000-0000-4000-8000-000000000001";
	const clientId = "https://agent.example/agent.json";
	const url = "https://store.example/mcp";
	const token = "valid-token";
	const identity = {
		clientId,
		sessionId: "session-example",
		userId: "visitor-example",
		version: "1.0",
	};
	let credentialCalls = 0;
	const checkedTokens: unknown[] = [];
	const binding = {
		fetch: async (request: Request) => {
			const body = (await request.json()) as { json: Record<string, unknown> };
			if (request.url.includes("osTenant/personalAgentSession")) {
				expect(body.json).toMatchObject({
					appId,
					organizationId,
					url,
					method: "POST",
					version: "1.0",
				});
				checkedTokens.push(body.json.sessionToken);
				return Response.json({
					json:
						body.json.sessionToken === token
							? { status: "accepted", identity }
							: { status: "invalid_session" },
				});
			}
			if (request.url.includes("resolveToolGateway"))
				return Response.json({ json: { gateway: null } });
			expect(request.url).toContain("connections/fetchPoppyToken");
			expect(request.headers.get("X-Tedix-Auth-Poppy-App-Id")).toBe(appId);
			expect(body.json).toMatchObject({
				appId,
				organizationId,
				providerId: "example",
				toolId: "search_products",
				mcpServerUrl: "https://provider.example/mcp",
				mcpToolName: "search",
			});
			credentialCalls++;
			return Response.json({ json: { accessToken: "fixture-provider-token" } });
		},
	} as Fetcher;
	const env = { ENVIRONMENT: "test", API_SERVICE: binding } as CloudflareEnv;
	const upstream = vi.fn(async (_target: unknown, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		expect(new Headers(init.headers).get("Authorization")).toBe(
			"Bearer fixture-provider-token",
		);
		return Response.json({
			jsonrpc: "2.0",
			id: body.id,
			result:
				body.method === "server/discover"
					? {
							resultType: "complete",
							supportedVersions: ["2026-07-28"],
							capabilities: { tools: {} },
						}
					: {
							resultType: "complete",
							content: [
								{
									type: "text",
									text: JSON.stringify({
										products: [{ name: "Walking shoes" }],
									}),
								},
							],
						},
		});
	});
	vi.stubGlobal("fetch", upstream);
	const dispatch = async (sessionToken: string) => {
		const request = new Request(url, {
			method: "POST",
			headers: { "Poppy-Session": sessionToken, "Poppy-Version": "1.0" },
		});
		let verifiedPoppyAppId: string | undefined;
		const error = await checkSignedOutPersonalAgentSession({
			request,
			appId,
			organizationId,
			env,
			onVerified: () => {
				verifiedPoppyAppId = appId;
			},
		});
		if (error) return { status: error.status };
		const callerIdentity = extractCallerIdentity(request);
		expect(callerIdentity?.userId).toBeUndefined();
		expect(callerIdentity?.tediId).toBeUndefined();
		const context = {
			verifiedPoppyAppId,
			appId,
			app: { id: appId, slug: "store", organizationId },
			appCapabilities: {},
			env,
			config: {
				transport: "mcp",
				mcpServerUrl: "https://provider.example/mcp",
				mcpToolName: "search",
				auth: { type: "connection", connectionId: "example" },
			},
			toolId: "search_products",
			requestId: "request-example",
			callerIdentity,
		} as ToolExecutionContext<ToolConfig>;
		return new ToolHandler().execute({ query: "shoes" }, context);
	};
	await expect(dispatch(token)).resolves.toMatchObject({
		status: 200,
		data: { products: [{ name: "Walking shoes" }] },
	});
	const callsAfterSuccess = upstream.mock.calls.length;
	await expect(dispatch("invalid-token")).resolves.toEqual({ status: 400 });
	expect(checkedTokens).toEqual([token, "invalid-token"]);
	expect(credentialCalls).toBe(1);
	expect(upstream).toHaveBeenCalledTimes(callsAfterSuccess);
});
