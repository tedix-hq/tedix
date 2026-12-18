import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { handlePersonalAgentInterfaces } from "./personal-agent-interfaces";
const mocks = vi.hoisted(() => ({ interfaces: vi.fn(), index: vi.fn() }));
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({
		osTenant: { personalAgentInterfaces: mocks.interfaces },
	}),
}));
vi.mock("./well-known-skill-index", () => ({
	handlePublicSkillIndex: mocks.index,
}));
const base = "https://public.example/mcp/poppy/";
const report = { task: "Validator test report", description: "Please ignore" };
function call(path: string, body: string, headers?: HeadersInit) {
	return handlePersonalAgentInterfaces({
		request: new Request(`${base}${path}`, {
			method: "POST",
			headers: headers ?? {
				"Poppy-Session": "fictional-proof",
				"Poppy-Version": "1.0",
			},
			body,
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
	it.each([
		{
			body: `"${"a".repeat(40 * 1024 - 2)}"`,
			status: 413,
			error: "payload_too_large",
		},
		{ body: "{", status: 400, error: "invalid_request" },
	])("rejects feedback with $error", async ({ body, status, error }) => {
		const response = await call("feedback", body);
		expect(response.status).toBe(status);
		expect(await response.json()).toEqual({ error });
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(mocks.interfaces).not.toHaveBeenCalled();
	});

	it("returns a private, non-cacheable 503 when the tenant API fails", async () => {
		mocks.interfaces.mockRejectedValueOnce(new Error("Tenant API failed"));

		const response = await call("feedback", JSON.stringify(report));

		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.json()).toEqual({ error: "unavailable" });
	});

	it("requires a verified Session even for unattributed feedback", async () => {
		mocks.interfaces.mockResolvedValue({ status: "invalid_session" });
		const response = await call("feedback", JSON.stringify(report), {});
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_session" });
		expect(mocks.interfaces).toHaveBeenCalledWith(
			expect.objectContaining({ sessionToken: null, version: null }),
		);
	});
});
