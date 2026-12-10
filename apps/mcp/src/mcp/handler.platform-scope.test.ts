import { describe, expect, it } from "vite-plus/test";
import { hasPlatformMcpScope } from "./handler-caller-scope";

describe("hasPlatformMcpScope", () => {
	it("permits explicit cross-tenant targets only for a verified platform scope", () => {
		expect(hasPlatformMcpScope({ scopes: ["platform:admin"] })).toBe(true);
		expect(hasPlatformMcpScope({ scopes: ["*"] })).toBe(true);
		expect(hasPlatformMcpScope({ scopes: ["mcp:settings.admin"] })).toBe(false);
		expect(hasPlatformMcpScope(undefined)).toBe(false);
	});
});
