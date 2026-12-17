import { describe, expect, it } from "vite-plus/test";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

describe("required-scope parity between the API field and the edge", () => {
	it("keeps a mount's per-tool scope when an RPC projection is renamed", () => {
		const tool = {
			toolId: "tedix__traverse_memory_graph",
			toolTypeId: "rpc",
			config: { endpoint: "memoryGraph/graph/traverse", transport: "rpc" },
			annotations: { readOnlyHint: true },
		};
		expect(
			resolveMcpToolRequiredScopes(tool, "tedix", {
				toolScopes: { tedix__graph_traverse: ["mcp:memory.admin"] },
			}),
		).toEqual(["mcp:memory.admin"]);
	});

	it("does not grant organization aliases a broad RPC or spoofed endpoint fallback", () => {
		for (const [endpoint, toolTypeId] of [
			["kernelRuntime/unreviewedOperation", "rpc"],
			["harness/unreviewedOperation", "rpc"],
			["osWorkspaces/outputs/unreviewedOperation", "rpc"],
			["osWorkspaces/outputs/create", "http"],
		]) {
			expect(() =>
				resolveMcpToolRequiredScopes(
					{
						toolId: "customer_unified__create_os_output",
						toolTypeId,
						config: { endpoint },
						annotations: { readOnlyHint: false },
					},
					"customer_unified",
					{},
				),
			).toThrow(/Missing MCP capability mapping/);
		}
	});
});
