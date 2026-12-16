import { describe, expect, it } from "vite-plus/test";
import { ListCatalogAppsInputSchema } from "@tedix/api-contract/schemas/catalog-apps";

describe("ListCatalogAppsInputSchema boolean filters", () => {
	it("parses REST query strings without coercing 'false' to true", () => {
		const parsed = ListCatalogAppsInputSchema.parse({
			hasWrites: "false",
			hasInteractive: "false",
		});
		expect(parsed.hasWrites).toBe(false);
		expect(parsed.hasInteractive).toBe(false);

		const truthy = ListCatalogAppsInputSchema.parse({
			hasWrites: "true",
			hasInteractive: "true",
		});
		expect(truthy.hasWrites).toBe(true);
		expect(truthy.hasInteractive).toBe(true);
	});

	it("keeps RPC booleans unchanged and leaves omitted filters unset", () => {
		const parsed = ListCatalogAppsInputSchema.parse({
			hasWrites: false,
			hasInteractive: true,
		});
		expect(parsed.hasWrites).toBe(false);
		expect(parsed.hasInteractive).toBe(true);

		const empty = ListCatalogAppsInputSchema.parse({});
		expect(empty.hasWrites).toBeUndefined();
		expect(empty.hasInteractive).toBeUndefined();
	});
});
