import { describe, expect, it } from "vite-plus/test";
import { parseTedixMcpAudience } from "./aih-audiences";

describe("Tedix MCP audiences", () => {
	it("rejects a non-canonical audience", () => {
		expect(
			parseTedixMcpAudience("https://acme.mcp.tedix.dev/mcp?tenant=other"),
		).toBeNull();
	});
});
