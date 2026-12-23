import { describe, expect, it } from "vite-plus/test";
import { BoundedJsonObjectSchema } from "./bounded-json";

const message = (value: unknown) => {
	const result = BoundedJsonObjectSchema.safeParse(value);
	return result.success ? null : result.error.issues[0]?.message;
};

describe("BoundedJsonObjectSchema budget message", () => {
	it("names the byte limit for a 40 KB object", () => {
		expect(message({ text: "x".repeat(40 * 1024) })).toContain("32768");
	});

	it("accepts 8 nested key levels and names the depth limit for 9", () => {
		let deep: Record<string, unknown> = { leaf: 1 };
		for (let level = 2; level <= 8; level++) deep = { n: deep };
		const atLimit = { ...deep, a: { b: [1, "x", null] } };
		expect(message(atLimit)).toBeNull();
		expect(message({ n: atLimit })).toContain("depth 8");
	});

	it("names the key and node limits", () => {
		const keys = Object.fromEntries(
			Array.from({ length: 257 }, (_, i) => [`k${i}`, 1]),
		);
		expect(message(keys)).toContain("256 keys");
		expect(message({ list: Array.from({ length: 2_100 }, () => 1) })).toContain(
			"2048 nodes",
		);
	});
});
