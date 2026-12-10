import { describe, expect, it } from "vite-plus/test";
import { structuredUiResultProjection } from "./result-identity";

describe("structuredResultIdentity", () => {
	it("keeps bounded MCP UI state and strips credentials", () => {
		const resourceUri = "ui://widgets/mcp-app/acme/r/comparison.html";
		expect(
			structuredUiResultProjection({
				items: [{ name: "Alpha", price: 42 }],
				secret: "do-not-copy",
				_meta: { ui: { resourceUri } },
			}),
		).toEqual({
			items: [{ name: "Alpha", price: 42 }],
			_meta: { ui: { resourceUri } },
		});
		expect(
			structuredUiResultProjection({
				_meta: { ui: { resourceUri: "https://example.com/not-an-mcp-app" } },
			}),
		).toBeNull();
	});
});
