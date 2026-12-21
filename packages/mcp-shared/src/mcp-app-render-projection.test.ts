import { describe, expect, it } from "vite-plus/test";
import { structuredUiResultProjection } from "./mcp-app-render-projection";

describe("structuredUiResultProjection", () => {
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

	it("preserves conditional operands in a persisted catalog calculation", () => {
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
		expect(
			structuredUiResultProjection({
				layoutSpec,
				_meta: {
					ui: { resourceUri: "ui://widgets/mcp-app/acme/r/packing.html" },
				},
			})?.layoutSpec,
		).toEqual(layoutSpec);
	});
});
