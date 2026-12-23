import { describe, expect, it, vi } from "vite-plus/test";
import type { ResolvedApp } from "../resolution-types";
const { identity } = vi.hoisted(() => ({
	identity: vi.fn().mockReturnValue({ authType: "external_agent" }),
}));
vi.mock("./caller-identity-headers", () => ({
	extractCallerIdentity: identity,
}));
vi.mock("./tenant-profile-candidate", () => ({
	resolveTenantProfileCandidate: async () => ({
		effect: { disposition: "allow" },
	}),
	tenantProfileCandidateIsBounded: () => true,
}));
import { isTenantPolicyEdgeAdmission } from "./tenant-edge-policy";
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
describe("tenant policy edge admission", () => {
	it("refuses batch calls", async () => {
		expect(await isTenantPolicyEdgeAdmission(input([call]))).toBe(false);
	});
	it.each(["gateway__edit", "*", "edit"])(
		"respects explicit scopes for %s",
		async (scopeKey) => {
			expect(
				await isTenantPolicyEdgeAdmission({
					...input(call),
					toolScopes: { [scopeKey]: ["connections.admin"] },
				}),
			).toBe(false);
		},
	);
	it("refuses caller-supplied metadata without verified identity", async () => {
		identity.mockReturnValueOnce(null);
		expect(
			await isTenantPolicyEdgeAdmission(
				input({ ...call, _meta: { verifiedBoundedCall: true } }),
			),
		).toBe(false);
	});
});
