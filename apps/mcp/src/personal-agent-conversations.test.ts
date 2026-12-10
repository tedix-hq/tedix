import { beforeEach, expect, it, vi } from "vite-plus/test";
import { handlePersonalAgentConversations } from "./personal-agent-conversations";
const call = vi.hoisted(() => vi.fn());
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ osTenant: { personalAgentConversation: call } }),
}));
const base = "https://public.example/mcp/poppy/conversations";
const invoke = (request: Request) =>
	handlePersonalAgentConversations({
		request,
		appId: "app",
		organizationId: "org",
		env: {} as CloudflareEnv,
	});
beforeEach(() => {
	vi.clearAllMocks();
	call.mockResolvedValue({
		httpStatus: 201,
		body: { conversation_id: "conversation" },
	});
});
it("forwards protocol input with a private response and no owner cookies or bearer", async () => {
	const response = await invoke(
		new Request(base, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Poppy-Session": "fictional-proof",
				"Poppy-Version": "1.0",
				Cookie: "owner=private",
				Authorization: "Bearer private",
			},
			body: JSON.stringify({
				id: "request",
				message: { author: { type: "agent" }, text: "Hi" },
			}),
		}),
	);
	expect(response.status).toBe(201);
	expect(response.headers.get("Cache-Control")).toContain("no-store");
	expect(await response.json()).toEqual({ conversation_id: "conversation" });
	expect(call).toHaveBeenCalledWith(
		expect.objectContaining({
			appId: "app",
			organizationId: "org",
			sessionToken: "fictional-proof",
			version: "1.0",
		}),
	);
	expect(JSON.stringify(call.mock.calls)).not.toContain("private");
});
