import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { checkSignedOutPersonalAgentSession } from "./personal-agent-session";

const { verify, getApiClient } = vi.hoisted(() => {
	const verify = vi.fn();
	return {
		verify,
		getApiClient: vi.fn(() => ({ osTenant: { personalAgentSession: verify } })),
	};
});
vi.mock("./lib/api-client", () => ({ getApiClient }));
const env = { API_SERVICE: {} } as CloudflareEnv;
const input = () => ({
	request: new Request("https://mcp.example/mcp", {
		headers: { "Poppy-Session": "fictional-jwt", "Poppy-Version": "1.0" },
	}),
	appId: "app-example",
	organizationId: "org-example",
	env,
});

describe("signed-out MCP Session gate", () => {
	beforeEach(() => vi.clearAllMocks());
	it("propagates infrastructure errors rather than accepting unverified identity", async () => {
		verify.mockRejectedValue(new Error("API unavailable"));
		await expect(checkSignedOutPersonalAgentSession(input())).rejects.toThrow(
			"API unavailable",
		);
	});
	it("tells only a client without any Poppy header where to sign in", async () => {
		verify.mockResolvedValue({ status: "version_unsupported" });
		const metadata =
			'resource_metadata="https://mcp.example/.well-known/oauth-protected-resource"';
		const bare = await checkSignedOutPersonalAgentSession({
			...input(),
			request: new Request("https://mcp.example/mcp"),
		});
		expect(bare?.status).toBe(401);
		expect(bare?.headers.get("WWW-Authenticate")).toBe(`Bearer ${metadata}`);

		const agent = await checkSignedOutPersonalAgentSession(input());
		expect(agent?.status).toBe(400);
		expect(await agent?.json()).toEqual({ error: "version_unsupported" });

		verify.mockResolvedValue({ status: "invalid_token" });
		const refused = await checkSignedOutPersonalAgentSession(input());
		expect(refused?.status).toBe(401);
		expect(refused?.headers.get("WWW-Authenticate")).toContain(metadata);
	});
});
