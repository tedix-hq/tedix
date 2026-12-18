import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ResolvedApp } from "../resolution-types";
const mocks = vi.hoisted(() => ({
	identity: vi.fn(),
	candidate: vi.fn(),
	bounded: vi.fn(),
}));
vi.mock("./caller-identity", async (importOriginal) => ({
	...(await importOriginal<typeof import("./caller-identity")>()),
	extractCallerIdentity: mocks.identity,
}));
vi.mock("./tenant-profile-candidate", () => ({
	resolveTenantProfileCandidate: mocks.candidate,
	tenantProfileCandidateIsBounded: mocks.bounded,
}));
import { isTenantPolicyEdgeAdmission } from "./tenant-edge-policy";
import { enforceMcpAccess } from "../mcp-access";
const app = {
	app: { id: "root", slug: "gateway" },
	metadata: {},
	tools: [{ id: "row", toolId: "gateway__edit", config: { transport: "mcp" } }],
} as unknown as ResolvedApp;
const input = (body: unknown) => ({
	request: new Request("https://gateway.example/mcp", {
		method: "POST",
		body: JSON.stringify(body),
	}),
	app,
	env: {} as CloudflareEnv,
});
const call = {
	method: "tools/call",
	params: { name: "gateway__edit", arguments: { page: "one" } },
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.identity.mockReturnValue({ authType: "external_agent" });
	mocks.candidate.mockResolvedValue({ effect: { disposition: "allow" } });
	mocks.bounded.mockReturnValue(true);
});
describe("tenant policy edge admission", () => {
	it("never trusts metadata, batch calls, missing verified identity or explicit scopes", async () => {
		expect(await isTenantPolicyEdgeAdmission(input([call]))).toBe(false);
		expect(
			await isTenantPolicyEdgeAdmission({
				...input(call),
				toolScopes: { gateway__edit: ["connections.admin"] },
			}),
		).toBe(false);
		expect(
			await isTenantPolicyEdgeAdmission({
				...input(call),
				toolScopes: { "*": ["connections.admin"] },
			}),
		).toBe(false);
		expect(
			await isTenantPolicyEdgeAdmission({
				...input(call),
				toolScopes: { edit: ["connections.admin"] },
			}),
		).toBe(false);
		mocks.identity.mockReturnValue(null);
		expect(
			await isTenantPolicyEdgeAdmission(
				input({ ...call, _meta: { verifiedBoundedCall: true } }),
			),
		).toBe(false);
		expect(mocks.candidate).not.toHaveBeenCalled();
	});
});
