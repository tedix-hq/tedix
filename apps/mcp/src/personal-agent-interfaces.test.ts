import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { handlePersonalAgentInterfaces } from "./personal-agent-interfaces";
const mocks = vi.hoisted(() => ({ interfaces: vi.fn(), index: vi.fn() }));
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({
		osTenant: { personalAgentInterfaces: mocks.interfaces },
	}),
}));
vi.mock("./well-known", () => ({ handlePublicSkillIndex: mocks.index }));
const base = "https://public.example/mcp/poppy/";
const report = { task: "Validator test report", description: "Please ignore" };
function call(path = "tasks", body?: unknown, headers?: HeadersInit) {
	return handlePersonalAgentInterfaces({
		request: new Request(`${base}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: headers ?? {
				"Poppy-Session": "fictional-proof",
				"Poppy-Version": "1.0",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
		appId: "app-example",
		organizationId: "org-example",
		env: {} as CloudflareEnv,
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.interfaces.mockResolvedValue({
		status: "accepted",
		excludedTasks: [{ task: "Delete an account" }],
		feedbackEndpoint: `${base}feedback`,
	});
	mocks.index.mockImplementation(async () =>
		Response.json({
			$schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
			skills: [],
		}),
	);
});
describe("public protocol interfaces", () => {
	it("requires a verified Session even for unattributed feedback", async () => {
		mocks.interfaces.mockResolvedValue({ status: "invalid_session" });
		const response = await call("feedback", report, {});
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_session" });
		expect(mocks.interfaces).toHaveBeenCalledWith(
			expect.objectContaining({ sessionToken: null, version: null }),
		);
	});
});
