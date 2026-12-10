import { expect, test } from "bun:test";
import { parseInventoryPage } from "./tedi-legacy-census";

const object = { id: "a".repeat(64), hasStoredData: true };

test("follows a cursor on a short cf page and recognizes the terminal page", () => {
	expect(
		parseInventoryPage(
			JSON.stringify([object]),
			'result_info: {"count":1,"cursor":"next-page"}\n',
		),
	).toEqual({ objects: [object], cursor: "next-page" });
	expect(
		parseInventoryPage("[]", 'result_info: {"count":0,"cursor":""}\n'),
	).toEqual({ objects: [], cursor: null });
});

test("refuses to infer coverage without pagination metadata or a storage flag", () => {
	expect(() => parseInventoryPage("[]", "")).toThrow("pagination");
	expect(() =>
		parseInventoryPage(
			JSON.stringify([{ id: object.id }]),
			'result_info: {"count":1,"cursor":""}',
		),
	).toThrow("storage flag");
});
