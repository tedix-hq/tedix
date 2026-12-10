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
});
