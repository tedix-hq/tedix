import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { describe, expect, it } from "vite-plus/test";
import { readResponseFields, ResponseSelectionError } from "./field-selection";

describe("readResponseFields limits", () => {
	it("refuses more than 100 paths and names the limit", () => {
		const _fields = Array.from({ length: 101 }, (_, i) => `a${i}`);
		expect(() => readResponseFields({ _fields })).toThrow(
			new ResponseSelectionError(
				"_fields accepts at most 100 paths; received 101",
			),
		);
		expect(readResponseFields({ _fields: _fields.slice(0, 100) })).toHaveLength(
			100,
		);
	});

	it("refuses a path longer than 256 characters and names the limit", () => {
		expect(() => readResponseFields({ _fields: ["a".repeat(300)] })).toThrow(
			/at most 256 characters/,
		);
		expect(readResponseFields({ _fields: ["a".repeat(256)] })).toHaveLength(1);
	});

	it("advertises both limits in the schema", () => {
		const schema = withFieldSelectionSchema({
			type: "object",
			properties: {},
		}) as { properties: { _fields: Record<string, unknown> } };
		expect(schema.properties._fields).toMatchObject({
			maxItems: 100,
			items: { maxLength: 256 },
		});
	});
});
