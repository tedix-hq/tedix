import { describe, expect, it } from "vite-plus/test";
import { tedisContract } from "./tedis";

describe("list tedis query input", () => {
	const schema = tedisContract.list["~orpc"].inputSchemas[0]!;

	it("parses includeRetired and includePrimaryModel from query strings", () => {
		const truthy = schema.safeParse({
			includeRetired: "true",
			includePrimaryModel: "true",
		});
		expect(truthy.success).toBe(true);
		if (truthy.success)
			expect(truthy.data).toMatchObject({
				includeRetired: true,
				includePrimaryModel: true,
			});

		const falsy = schema.safeParse({
			includeRetired: "false",
			includePrimaryModel: "false",
		});
		expect(falsy.success).toBe(true);
		if (falsy.success)
			expect(falsy.data).toMatchObject({
				includeRetired: false,
				includePrimaryModel: false,
			});
	});

	it("rejects other strings", () => {
		expect(schema.safeParse({ includeRetired: "yes" }).success).toBe(false);
	});
});
