import { describe, expect, it } from "vite-plus/test";
import { resolveMcpToolRequiredScopes } from "./tool-scopes";

describe("required-scope parity between the API field and the edge", () => {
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
