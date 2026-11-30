import { describe, expect, it } from "vite-plus/test";
import { sortToolsDeterministically } from "./tools-list-order";

describe("tools/list deterministic ordering (prompt-cache hits)", () => {
	it("sorts named rows stably by UTF-16 order while preserving placeholder slots", () => {
		const first = Object.freeze({ name: "a", id: 1 });
		const second = Object.freeze({ name: "a", id: 2 });
		const empty = Object.freeze({ name: "" });
		const upper = Object.freeze({ name: "A" });
		const supplementary = Object.freeze({ name: "\u{10000}" });
		const privateUse = Object.freeze({ name: "\uE000" });
		const unnamed = Object.freeze({ other: true });
		const numeric = Object.freeze({ name: 42 });
		const nullable = Object.freeze({ name: null });
		const tools = [
			privateUse,
			unnamed,
			first,
			upper,
			numeric,
			supplementary,
			second,
			empty,
			nullable,
		];

		expect(sortToolsDeterministically(tools)).toBe(tools);
		const expected = [
			empty,
			unnamed,
			upper,
			first,
			numeric,
			second,
			supplementary,
			privateUse,
			nullable,
		];
		expect(tools).toHaveLength(expected.length);
		for (const [index, row] of expected.entries()) {
			expect(tools[index]).toBe(row);
		}
	});

	it("preserves identities and duplicate stability for all-named frozen rows", () => {
		const first = Object.freeze({ name: "beta", id: 1 });
		const second = Object.freeze({ name: "beta", id: 2 });
		const alpha = Object.freeze({ name: "alpha" });
		const tools = [first, alpha, second];
		for (let pass = 0; pass < 2; pass++) {
			expect(sortToolsDeterministically(tools)).toBe(tools);
			expect(tools[0]).toBe(alpha);
			expect(tools[1]).toBe(first);
			expect(tools[2]).toBe(second);
		}
	});

	it("keeps all-nameless frozen rows in place and handles an empty array", () => {
		const original = [
			Object.freeze({ other: true }),
			Object.freeze({ name: undefined }),
			Object.freeze({ name: null }),
			Object.freeze({ name: false }),
			Object.freeze({ name: 42 }),
		];
		const tools = [...original];
		for (let pass = 0; pass < 2; pass++) {
			expect(sortToolsDeterministically(tools)).toBe(tools);
			expect(tools).toHaveLength(original.length);
			for (const [index, row] of original.entries()) {
				expect(tools[index]).toBe(row);
			}
		}
		const empty: unknown[] = [];
		expect(sortToolsDeterministically(empty)).toBe(empty);
		expect(empty).toEqual([]);
	});
});
