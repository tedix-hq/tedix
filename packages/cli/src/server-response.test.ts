import { describe, expect, test } from "bun:test";
import * as z from "zod";
import { parseServerResponse } from "./server-response";

const Row = z.strictObject({
	id: z.string(),
	owner: z.strictObject({ name: z.string() }).nullable(),
});
const Page = z.strictObject({
	data: z.array(Row),
	next: z.strictObject({ at: z.string() }).nullable(),
});

describe("server responses newer than this CLI", () => {
	test("ignores unknown fields at every depth and returns the known ones", () => {
		const value = {
			data: [{ id: "a", owner: { name: "Ada", team: "x" }, score: 1 }],
			next: { at: "t", page: 2 },
			total: 1,
		};
		const before = JSON.stringify(value);
		expect(parseServerResponse(Page, value, "The page")).toEqual({
			data: [{ id: "a", owner: { name: "Ada" } }],
			next: { at: "t" },
		});
		expect(JSON.stringify(value)).toBe(before);
	});
});
