import { describe, expect, it } from "vite-plus/test";
import { buildPortableCatalogTool } from "./portable-webmcp-catalog-tool";

describe("Portable WebMCP catalog builder", () => {
	it("projects only bounded scalar inputs and keeps tenant authority absent", () => {
		expect(
			buildPortableCatalogTool({
				toolId: "orders_list",
				callable: "acme_staging.orders_list",
				title: "Orders",
				description: "List orders",
				writeCapability: "read",
				inputSchema: {
					type: "object",
					properties: {
						limit: { type: "integer", description: "Maximum rows" },
						companyId: { type: "object" },
						filters: { type: "array" },
					},
					required: ["limit", "companyId"],
				},
			}),
		).toEqual({
			callable: "acme_staging.orders_list",
			name: "orders_list",
			description: "List orders",
			inputSchema: {
				type: "object",
				properties: {
					limit: { type: "integer", description: "Maximum rows" },
				},
				required: ["limit"],
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, untrustedContentHint: true },
		});
	});
});
