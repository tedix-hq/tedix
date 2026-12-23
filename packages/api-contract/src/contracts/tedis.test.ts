import { describe, expect, it } from "vite-plus/test";
import { tedisContract } from "./tedis";

describe("list tedis query input", () => {
	const schema = tedisContract.list["~orpc"].inputSchemas[0]!;

	it("parses the two query flags independently", () => {
		for (const expected of [
			{ includeRetired: true, includePrimaryModel: false },
			{ includeRetired: false, includePrimaryModel: true },
		]) {
			const query = {
				includeRetired: String(expected.includeRetired),
				includePrimaryModel: String(expected.includePrimaryModel),
			};
			expect(schema.parse(query)).toMatchObject(expected);
		}
	});

	it("rejects other strings", () => {
		expect(schema.safeParse({ includeRetired: "yes" }).success).toBe(false);
	});
});
