import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { describe, expect, it } from "vite-plus/test";
import { viewRowOrder } from "./sheet-grid";
import { deleteRows, insertRows } from "./workbook-rows-columns";
import {
	autoSum,
	dragFill,
	fillRange,
	fillSeries,
	sortFilter,
	sortRange,
} from "./workbook-sort-fill";

describe("workbook sort and fill", () => {
	it("fills relative formulas and formatting from the first row", () => {
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["Amount", "Total"],
			rows: [
				[2, "=A1*$A$1"],
				[3, null],
			],
		});
		const sheet = workbook.sheets[0]!;
		sheet.rows[0]![1]!.format = { bold: true };
		const filled = fillRange(
			workbook,
			sheet.id,
			{ rowStart: 0, rowEnd: 1, columnStart: 1, columnEnd: 1 },
			"down",
		);

		expect(filled.sheets[0]!.rows[1]![1]).toMatchObject({
			input: "=A2*$A$1",
			format: { bold: true },
		});
	});

	it.each([
		[["2026-03-30"], ["2026-03-31", "2026-04-01"]],
		[
			["2026-12-21", "2026-12-28"],
			["2027-01-04", "2027-01-11"],
		],
		[
			["2026-01-31", "2026-03-31"],
			["2026-05-31", "2026-07-31"],
		],
		[["30.03.2026"], ["31.03.2026", "01.04.2026"]],
		[["Sat"], ["Sun", "Mon"]],
		[
			["Mi", "Do"],
			["Fr", "Sa"],
		],
	])("continues %j in the calendar", (values, next) => {
		const at = fillSeries(values);
		expect([at?.(values.length), at?.(values.length + 1)]).toEqual(next);
	});

	it.each(["4/5/2026", "08:00-16:00", "08:00", "8-16"])(
		"repeats %s instead of counting its last digits",
		(value) => expect(fillSeries([value])).toBeUndefined(),
	);

	it("extends each drag-fill column's series into new rows", () => {
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["Amount", "Item"],
			rows: [
				[2, "Item 01"],
				[4, "Item 03"],
			],
		});
		const source = { rowStart: 0, rowEnd: 1, columnStart: 0, columnEnd: 1 };
		const filled = dragFill(workbook, workbook.sheets[0]!.id, source, {
			...source,
			rowEnd: 2,
		});

		expect(filled.sheets[0]!.rows[2]?.map((cell) => cell?.value)).toEqual([
			6,
			"Item 05",
		]);
		expect(fillSeries(["Item 01", "Item 03"])?.(-1)).toBeNull();
	});

	it("keeps headings on top and a total below when sorting from one cell", () => {
		const workbook = evaluateWorkbook(
			workbookFromProjection({
				kind: "sheet",
				columns: ["A", "B"],
				rows: [
					["Item", "Cost"],
					["Rent", 1200],
					["Flour", 350.5],
					["Total", "=SUM(B2:B3)"],
				],
			}),
		);
		const sheet = workbook.sheets[0]!;
		const sorted = evaluateWorkbook(
			sortRange(
				workbook,
				sheet.id,
				{ rowStart: 2, rowEnd: 2, columnStart: 1, columnEnd: 1 },
				1,
				"ascending",
			),
		);
		expect(
			sorted.sheets[0]!.rows.map((row) => row.map((cell) => cell?.value)),
		).toEqual([
			["Item", "Cost"],
			["Flour", 350.5],
			["Rent", 1200],
			["Total", 1550.5],
		]);
	});

	it("sorts table rows together and sums the sorted values", () => {
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["Amount", "Item"],
			rows: [
				[4, "Four"],
				[2, "Two"],
			],
		});
		const sheetId = workbook.sheets[0]!.id;
		const range = { rowStart: 0, rowEnd: 1, columnStart: 0, columnEnd: 0 };
		const sorted = sortRange(workbook, sheetId, range, 0, "ascending");
		const summed = autoSum(sorted, sheetId, range);

		expect(
			summed.sheets[0]!.rows.map((row) => row.map((cell) => cell?.input)),
		).toEqual([
			["2", "Two"],
			["4", "Four"],
			["=SUM(A1:A2)", ""],
		]);
		expect(sortFilter(workbook, sheetId, 0, "asc").sheets[0]).toBe(
			workbook.sheets[0],
		);
	});

	it("recognizes a heading above text dates without moving it or splitting rows", () => {
		const rows = [
			["Contract", "End date", "Owner", "Stage"],
			["Contract 1", "2026-12-20", "Alex", "Active"],
			["Contract 12", "2026-01-15", "Sam", "Review"],
		];
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["A", "B", "C", "D"],
			rows,
		});
		const { id } = workbook.sheets[0]!;
		const selection = { rowStart: 1, rowEnd: 1, columnStart: 1, columnEnd: 1 };
		const sort = (headers?: boolean) =>
			sortRange(
				workbook,
				id,
				selection,
				1,
				"ascending",
				headers,
			).sheets[0]!.rows.map((row) => row.map((cell) => cell?.input));

		expect(sort()).toEqual([rows[0], rows[2], rows[1]]);
		expect(sort(false)).toEqual([rows[2], rows[1], rows[0]]);
	});

	it("includes the first row of headerless text data unless explicitly excluded", () => {
		const rows = [
			["Zoe", "2026-12-20"],
			["Alex", "2026-01-15"],
			["Sam", "2026-06-19"],
		];
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["A", "B"],
			rows,
		});
		const sheet = workbook.sheets[0]!;
		sheet.frozenRows = 1;
		const selection = { rowStart: 1, rowEnd: 1, columnStart: 0, columnEnd: 0 };
		const sort = (headers?: boolean) =>
			sortRange(
				workbook,
				sheet.id,
				selection,
				0,
				"ascending",
				headers,
			).sheets[0]!.rows.map((row) => row.map((cell) => cell?.input));

		expect(sort()).toEqual([rows[1], rows[2], rows[0]]);
		expect(sort(true)).toEqual(rows);
	});
});

it("keeps invalid and ambiguous deadlines out of all sort keys and overdue rules", () => {
	const values = [
		"Deadline",
		"31/02/2027",
		"03/07/2000",
		"31/12/2000",
		"2000-02-29",
		60,
		7,
		null,
	];
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Deadline", "Text"],
		rows: values.map((value) => [value, value]),
	});
	const sheet = workbook.sheets[0]!;
	const { id } = sheet;
	sheet.columns[0]!.dateValidation = "afterHeader";
	sheet.rows[5]![0]!.format = { numberFormat: "date" }; // Excel's fictitious 1900-02-29.
	sheet.colorRules = [
		{ id: "overdue", range: "A1:B8", when: "beforeToday", bold: true },
	];
	const format = cellFormats(sheet);
	expect(
		values.map((_, row) => !!format(sheet.rows[row]?.[0], row, 0)?.bold),
	).toEqual([false, false, false, true, true, false, false, false]);
	expect(format(sheet.rows[6]?.[1], 6, 1)?.bold).toBe(true);
	const range = { rowStart: 0, rowEnd: 7, columnStart: 0, columnEnd: 1 };
	const dateInputs = (sorted: typeof workbook) =>
		sorted.sheets[0]!.rows.map((row) => row[0]?.input);
	const ascending = sortRange(workbook, id, range, 0, "ascending");
	expect(dateInputs(ascending)).toEqual([
		"Deadline",
		"2000-02-29",
		"31/12/2000",
		"31/02/2027",
		"03/07/2000",
		"60",
		"7",
		"",
	]);
	expect(ascending.sheets[0]!.rows.map((row) => row[1]?.input)).toEqual(
		dateInputs(ascending),
	);
	sheet.filter = {
		row: 0,
		endRow: 7,
		columns: [0, 1],
		criteria: {},
		rowOrder: [],
		sort: null,
		conditions: { 0: { kind: "dateBefore", day: "2000-07-01" } },
	};
	expect([...filteredRows(sheet)]).toEqual([3]);
	expect(dateInputs(sortFilter(workbook, id, 0, "desc"))).toEqual([
		"Deadline",
		"31/12/2000",
		"2000-02-29",
		"31/02/2027",
		"03/07/2000",
		"60",
		"7",
		"",
	]);
	expect(
		viewRowOrder(sheet, {
			sort: { column: 0, direction: "descending" },
			display: () => "",
		}),
	).toEqual([0, 3, 4, 1, 2, 5, 6, 7]);
});

it("moves color rules with inserted and deleted rows, also for a whole column", () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Amount"],
		rows: [[1], [2], [3], [4]],
	});
	const { id } = workbook.sheets[0]!;
	const rule = { when: "lessThan", value: "0", bold: true } as const;
	workbook.sheets[0]!.colorRules = [
		{ id: "some", range: "A2:A3", ...rule },
		{ id: "column", range: "A1:A50000", ...rule },
	];
	const ranges = (changed: typeof workbook) =>
		changed.sheets[0]!.colorRules!.map(({ range }) => range);
	expect(ranges(insertRows(workbook, id, 0, 2))).toEqual([
		"A4:A5",
		"A1:A50000",
	]);
	expect(ranges(deleteRows(workbook, id, 1, 2))).toEqual(["A1:A50000"]);
});
