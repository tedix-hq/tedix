import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { deriveToolSchema } from "@/lib/webmcp/derive-schema";

const contract = z
	.object({
		id: z.uuid(),
		title: z.string().min(1).max(500),
		kind: z.enum(["a", "b", "c"]).default("c"),
		note: z.string().max(2000).optional().describe("contract note"),
		expectedRevision: z.number().int().positive().optional(),
		when: z.iso.datetime().optional(),
	})
	.strict();

describe("deriveToolSchema", () => {
	it("derives picked fields with contract constraints and contract-required keys", () => {
		const schema = deriveToolSchema(contract, {
			pick: ["id", "title", "kind", "note"],
		});
		expect(schema["type"]).toBe("object");
		expect(schema["$schema"]).toBeUndefined();
		const props = schema["properties"] as Record<
			string,
			Record<string, unknown>
		>;
		expect(Object.keys(props)).toEqual(["id", "title", "kind", "note"]);
		expect(props["title"]).toMatchObject({
			type: "string",
			minLength: 1,
			maxLength: 500,
		});
		expect(props["kind"]).toMatchObject({ enum: ["a", "b", "c"] });
		// io:"input": a defaulted field is optional for the caller.
		expect(schema["required"]).toEqual(["id", "title"]);
		// A `.strict()` contract derives additionalProperties: false.
		expect(schema["additionalProperties"]).toBe(false);
	});
});
