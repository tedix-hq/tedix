import * as z from "zod";
import { describe, expect, it } from "vite-plus/test";
import { zodToStructuredOutputJsonSchema } from "./tool-json-schema";

describe("zodToStructuredOutputJsonSchema", () => {
	it("wraps root arrays in the ToolHandler structuredContent envelope", () => {
		const schema = zodToStructuredOutputJsonSchema(
			z.array(z.object({ id: z.uuid(), label: z.string() })),
		);

		expect(schema).toMatchObject({
			type: "object",
			required: ["data"],
			additionalProperties: false,
			properties: {
				data: {
					type: "array",
					items: {
						type: "object",
						required: ["id", "label"],
					},
				},
			},
		});
	});
});
