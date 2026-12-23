import { describe, expect, it } from "vite-plus/test";
import { ListCatalogAppsInputSchema } from "@tedix/api-contract/schemas/catalog-apps";

describe("ListCatalogAppsInputSchema boolean filters", () => {
	it("parses REST query strings without coercing 'false' to true", () => {
		expect(
			ListCatalogAppsInputSchema.parse({
				hasWrites: "false",
				hasInteractive: "true",
			}),
		).toMatchObject({
			hasWrites: false,
			hasInteractive: true,
		});
		expect(
			ListCatalogAppsInputSchema.parse({ hasInteractive: "false" })
				.hasInteractive,
		).toBe(false);
	});

	it("keeps RPC booleans unchanged and leaves omitted filters unset", () => {
		const filters = { hasWrites: false, hasInteractive: true };
		expect(ListCatalogAppsInputSchema.parse(filters)).toMatchObject(filters);

		const empty = ListCatalogAppsInputSchema.parse({});
		expect(empty.hasWrites).toBeUndefined();
		expect(empty.hasInteractive).toBeUndefined();
	});
});
