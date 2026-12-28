import { expect, it } from "vite-plus/test";
import { getNestedValue, sortRows } from "./data-table-sort";

function sorted(values: unknown[], direction: "asc" | "desc") {
	const rows = values.map((value) => ({ reading: { value } }));
	return sortRows(rows, "reading.value", direction).map((row) =>
		getNestedValue(row, "reading.value"),
	);
}

it("orders signed and decimal numbers by value in both directions", () => {
	const values = [1.2, -2, 1.11, -10];
	expect(sorted(values, "asc")).toEqual([-10, -2, 1.11, 1.2]);
	expect(sorted(values, "desc")).toEqual([1.2, 1.11, -2, -10]);
});

it("keeps natural text order", () => {
	expect(sorted(["Item 10", "Item 2"], "asc")).toEqual(["Item 2", "Item 10"]);
	expect(sorted(["Item 2", "Item 10"], "desc")).toEqual(["Item 10", "Item 2"]);
});

it("orders a column of blanks, numbers and text the same from any start", () => {
	const expected = [null, -10, -2, 1.11, 1.2, "-5 kg"];
	expect(sorted([-10, "-5 kg", 1.2, -2, null, 1.11], "asc")).toEqual(expected);
	expect(sorted([1.11, -2, "-5 kg", null, -10, 1.2], "asc")).toEqual(expected);
});

it("keeps tied rows in input order and leaves the input unchanged", () => {
	const rows = [
		{ id: "a", value: 2 },
		{ id: "b", value: -1 },
		{ id: "c", value: 2 },
	];
	const ids = (direction: "asc" | "desc") =>
		sortRows(rows, "value", direction).map((row) => row.id);
	expect(ids("asc")).toEqual(["b", "a", "c"]);
	expect(ids("desc")).toEqual(["a", "c", "b"]);
	expect(rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
});
