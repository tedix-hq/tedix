import { describe, expect, it } from "vite-plus/test";
import { structuredUiResultProjection } from "./mcp-app-render-projection";

describe("structuredUiResultProjection", () => {
	it("rejects non-MCP resource URLs", () => {
		expect(
			structuredUiResultProjection({
				_meta: { ui: { resourceUri: "https://example.com/not-an-mcp-app" } },
			}),
		).toBeNull();
	});

	it("strips credentials while preserving items and nested conditional operands", () => {
		const layoutSpec = {
			root: "total",
			elements: {
				total: {
					type: "Text",
					props: {
						text: {
							$format: "number",
							value: {
								$math: "add",
								a: { $state: "/actual" },
								b: {
									$cond: { $state: "/includeSpare" },
									$then: { $state: "/spare" },
									$else: 0,
								},
							},
						},
					},
				},
			},
		};
		const uiState = {
			items: [{ name: "Alpha", price: 42 }],
			layoutSpec,
			_meta: {
				ui: { resourceUri: "ui://widgets/mcp-app/acme/r/packing.html" },
			},
		};
		expect(
			structuredUiResultProjection({ ...uiState, secret: "do-not-copy" }),
		).toEqual(uiState);
	});
});
