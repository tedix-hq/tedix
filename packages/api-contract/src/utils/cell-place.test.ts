import { describe, expect, it } from "vite-plus/test";
import type { OsWorkbook } from "../schemas/os-output-workbook";
import { cellPlaceAt, followCells } from "./cell-place";

type Input = string | null;
const book = (rows: Input[][], columns = "ABCDEFG".slice(0, rows[0]!.length)) =>
	({
		activeSheetId: "s",
		sheets: [
			{
				id: "s",
				name: "Plan",
				columns: [...columns].map((id) => ({ id, label: id, width: 120 })),
				rows: rows.map((row) =>
					row.map((input) => input && { input, value: input }),
				),
				frozenRows: 0,
				frozenColumns: 0,
			},
		],
	}) as OsWorkbook;
const rows: Input[][] = [
	["Item", "Price", "Double"],
	["Ada", "3", "=B2*2"],
	["Ben", "1", "=B3*2"],
	["Cleo", "2", "=B4*2"],
	["Dana", "2", "=B5*2"],
];
const at = (content: OsWorkbook, row: number, column = 1, last = row) =>
	cellPlaceAt(
		content.sheets[0]!,
		{ from: row, to: last },
		{ from: column, to: column },
	);
const follow = (from: Input[][], to: Input[][], row: number, column = 1) =>
	followCells(book(from), book(to), true, at(book(from), row, column))?.range;
const edit = (row: number, column: number, input: Input) =>
	rows.map((line, r) =>
		line.map((cell, c) => (r === row && c === column ? input : cell)),
	);

// A comment that lands on another row tells people something false about it.
describe("a comment on a cell", () => {
	it("stays where it is when its cell or its row is edited", () => {
		expect(follow(rows, edit(2, 1, "9"), 2)).toBe("B3");
		expect(follow(rows, edit(2, 1, null), 2)).toBe("B3");
		expect(follow(rows, edit(2, 0, "Bea"), 2)).toBe("B3");
		// Two people's status cells trade values: that is typing, not a sort.
		const swapped = edit(1, 1, "1");
		swapped[2]![1] = "3";
		expect(follow(rows, swapped, 1)).toBe("B2");
		// A price column filled in one go, and one column pasted over.
		expect(
			follow(
				rows,
				rows.map(([a, , c], i) => [a!, i ? `${i}0` : "Price", c!]),
				3,
			),
		).toBe("B4");
		expect(follow([["a"], ["b"], ["c"]], [["x"], ["y"], ["z"]], 1, 0)).toBe(
			"A2",
		);
	});

	it("moves with its row when rows are inserted, deleted or sorted, and back", () => {
		const inserted = [
			rows[0]!,
			[null, null, null],
			["Ada", "3", "=B3*2"],
			["Ben", "1", "=B4*2"],
			["Cleo", "2", "=B5*2"],
			["Dana", "2", "=B6*2"],
		];
		expect(follow(rows, inserted, 2, 2)).toBe("C4");
		expect(follow(inserted, rows, 3, 2)).toBe("C3");
		expect(follow(rows, rows.toSpliced(1, 1), 3)).toBe("B3");
		const sorted = [
			rows[0]!,
			["Ben", "1", "=B2*2"],
			["Cleo", "2", "=B3*2"],
			["Dana", "2", "=B4*2"],
			["Ada", "3", "=B5*2"],
		];
		for (const [before, after] of [
			[1, 4],
			[2, 1],
			[3, 2],
			[4, 3],
		] as const) {
			expect(follow(rows, sorted, before)).toBe(`B${after + 1}`);
			expect(follow(sorted, rows, after)).toBe(`B${before + 1}`);
		}
		// Sorted, and its price changed, before one save.
		const both = sorted.map((line) => [...line]);
		both[4]![1] = "4";
		expect(follow(rows, both, 1)).toBe("B5");
	});

	it("moves with a sorted table that stands beside another one", () => {
		const beside: Input[][] = [
			["Ada", "3", null, "x1"],
			["Ben", "1", null, "x2"],
			["Cleo", "2", null, "x3"],
		];
		const sorted: Input[][] = [
			["Ben", "1", null, "x1"],
			["Cleo", "2", null, "x2"],
			["Ada", "3", null, "x3"],
		];
		expect(follow(beside, sorted, 0)).toBe("B3");
		expect(follow(beside, sorted, 0, 3)).toBe("D1");
	});

	it("says it is gone rather than sit on another row", () => {
		expect(follow(rows, rows.toSpliced(2, 1), 2)).toBeUndefined();
		const twice = [...rows, rows[4]!, rows[4]!];
		expect(follow(twice, twice.toSpliced(4, 1), 5)).toBeUndefined();
		expect(
			follow(
				rows,
				[["New"], ["plan"], ["for"], ["next"], ["year"]].map((line) => [
					...line,
					"a",
					"b",
				]),
				2,
			),
		).toBeUndefined();
	});

	it("comes back with its row, and only with its row", () => {
		const place = at(book(rows), 2);
		const without = book(rows.toSpliced(2, 1));
		const back = (to: Input[][]) =>
			followCells(without, book(to), false, place)?.range;
		expect(back(rows)).toBe("B3");
		expect(back([...rows.toSpliced(2, 1), ["Ben", "1", "=B5*2"]])).toBe("B5");
		expect(back(edit(2, 0, "Bea"))).toBeUndefined();
	});

	it("keeps a range together and follows columns by their id", () => {
		const place = at(book(rows), 1, 1, 3);
		expect(
			followCells(
				book(rows),
				book(rows.toSpliced(2, 0, ["Bo", "7", "=B3*2"])),
				true,
				place,
			)?.range,
		).toBe("B2:B5");
		const shifted = rows.map(([a, b, c]) => [null, a!, b!, c!]);
		expect(
			followCells(book(rows), book(shifted, "ZABC"), true, place)?.range,
		).toBe("C2:C4");
		expect(
			followCells(
				book(rows),
				book(
					rows.map(([a, , c]) => [a!, c!]),
					"AC",
				),
				true,
				place,
			),
		).toBeNull();
	});
});
