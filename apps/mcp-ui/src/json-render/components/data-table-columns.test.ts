import { describe, expect, it } from "vite-plus/test";
import { normalizeColumns } from "./data-table-columns";

type Row = Record<string, unknown>;

function fields(rows: Row[]) {
	return normalizeColumns(null, rows).map((column) => column.field);
}

describe("inferred table columns", () => {
	it("reads each repeated object field at most once per row", () => {
		let reads = 0;
		const rowCount = 2_000;
		const objectFields = ["a", "b", "c", "d"];
		const rows = Array.from({ length: rowCount }, (_, index) => {
			const row: Row = {};
			for (const field of objectFields) row[field] = { index };
			row.late = index === rowCount - 1 ? "scalar" : { index };
			if (index === rowCount - 1) row.sparse = { index };
			return new Proxy(row, {
				get(target, key, receiver) {
					reads += 1;
					return Reflect.get(target, key, receiver);
				},
			});
		});

		// "sparse" only holds an object, but rows without it count as empty.
		expect(fields(rows)).toEqual(["late", "sparse"]);
		expect(reads).toBeLessThanOrEqual(rowCount * (objectFields.length + 2));
	});

	it("keeps first-seen order, null fields and the six-column limit", () => {
		const nested = { nested: true };
		expect(
			fields([
				{ skip: nested, b: nested, a: null, c: 1 },
				{ skip: [1], b: "late", a: nested, c: 2, d: true, e: "", f: 0, g: 1 },
			]),
		).toEqual(["b", "a", "c", "d", "e", "f"]);
	});
});
