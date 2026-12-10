import { describe, expect, it } from "vite-plus/test";

import { mountedAppToolScopes } from "./aggregate-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";

describe("organization mount tool scopes", () => {
	it("carries only an app's own per-tool keys", () => {
		expect(
			mountedAppToolScopes("acme_unified_bench", ["calculate", "other"], {
				calculate: ["mcp:apps.read"],
				"*": ["mcp:apps"],
			}),
		).toEqual({ acme_unified_bench__calculate: ["mcp:apps.read"] });
	});
});
