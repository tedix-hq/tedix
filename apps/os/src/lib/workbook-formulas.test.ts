import type { OsWorkbook } from "@tedix/api-contract/schemas/os-workspaces";
import { describe, expect, it } from "vite-plus/test";
import {
	evaluateWorkbook,
	formatWorkbookValue,
	WORKBOOK_SUPPORTED_FORMULA_COUNT,
} from "./workbook-formulas";

const workbook = (): OsWorkbook => ({
	activeSheetId: "current",
	sheets: [
		{
			id: "current",
			name: "Current",
			frozenRows: 0,
			frozenColumns: 0,
			columns: ["A", "B", "C"].map((label) => ({
				id: label,
				label,
				width: 120,
			})),
			rows: [
				[
					{ input: "2", value: null },
					{ input: "3", value: null },
					{ input: "=SUM(A1:B1)", value: null },
				],
			],
		},
		{
			id: "prior",
			name: "Prior Year",
			frozenRows: 0,
			frozenColumns: 0,
			columns: [{ id: "A", label: "A", width: 120 }],
			rows: [[{ input: "10", value: null }]],
		},
	],
});

describe("workbook formulas", () => {
	it("evaluates literals, ranges, and dependent formulas without eval", () => {
		const evaluated = evaluateWorkbook(workbook());
		expect(evaluated.sheets[0]?.rows[0]?.map((cell) => cell?.value)).toEqual([
			2, 3, 5,
		]);
	});
	it("keeps sparse rows sparse while recalculating populated cells", () => {
		const value = workbook();
		value.sheets[0]!.rows = [[{ input: "2", value: null }, null]];
		expect(evaluateWorkbook(value).sheets[0]!.rows[0]).toEqual([
			{ input: "2", value: 2 },
			null,
		]);
	});

	it("evaluates quoted cross-sheet references", () => {
		const value = workbook();
		value.sheets[0]!.rows.push([{ input: "='Prior Year'!A1+5", value: null }]);
		const evaluated = evaluateWorkbook(value);
		expect(evaluated.sheets[0]?.rows[1]?.[0]?.value).toBe(15);
	});

	it("exposes the Excel-style inventory and deterministic formats", () => {
		expect(WORKBOOK_SUPPORTED_FORMULA_COUNT).toBeGreaterThan(100);
		expect(
			formatWorkbookValue({
				input: "0.25",
				value: 0.25,
				format: { numberFormat: "percent" },
			}),
		).toContain("25");
		expect(
			formatWorkbookValue({
				input: "12",
				value: 12,
				format: { numberFormat: "scientific" },
			}),
		).toBe("1.2000e+1");
	});
	it("retains literal input under plain text formatting", () => {
		const book = workbook();
		book.sheets[0]!.rows[0]![0] = {
			input: "0012",
			value: null,
			format: { numberFormat: "text" },
		};
		book.sheets[0]!.rows[0]![1] = {
			input: "=1+2",
			value: null,
			format: { numberFormat: "text" },
		};
		expect(
			evaluateWorkbook(book)
				.sheets[0]!.rows[0]!.slice(0, 2)
				.map((cell) => cell?.value),
		).toEqual(["0012", "=1+2"]);
	});
	it("matches reference cases from Cloudflare OS PR #886 formula.test.ts", () => {
		const cases = [
			["=SUM(A1:A4)", 6],
			["=COUNT(A1:A5)", 3],
			["=COUNTA(A1:A5)", 4],
			["=COUNTBLANK(A1:A5)", 1],
			["=AVERAGE(A1:A3)", 2],
			['=SUMIF(A1:A3,">1")', 5],
			['=COUNTIF(A1:A3,">1")', 2],
			['=COUNTIF(D1:D3,"*an*")', 1],
			['=COUNTIF(A1:A5,"")', 1],
			["=ROUND(2.5,0)", 3],
			["=MOD(-3,2)", 1],
			['=IFERROR(1/0,"e")', "e"],
			['=VLOOKUP("Apple",D2:D3,1,FALSE)', "Apple"],
			['=MATCH("banana",D1:D3,0)', 3],
			["=VLOOKUP(9,L1:M3,2)", "c"],
			["=MATCH(9,L1:L3)", 3],
			["=INDEX(A1:A3,2)", 2],
			["=DATE(2024,1,15)", 45306],
			["=DATE(2024,13,1)", 45658],
			["=YEAR(45306)", 2024],
			["=WEEKDAY(45306)", 2],
			["=EOMONTH(45306,1)", 45351],
			["=EDATE(45322,1)", 45351],
			['=DATEDIF(45306,45700,"M")', 12],
			["=SUMPRODUCT(A1:A3,A1:A3)", 14],
			["=B2*2", 0.2],
			["=B3+1", 1001],
			["=SUM(B1:B3)", 1000.1],
			['="10"=10', false],
			["=A1&A2", "12"],
			["='Prior Year'!A1*2", 20],
			["=SUM('Prior Year'!A1:A2)", 30],
			["='My Sheet'!A1", "hi"],
			["=NoSheet!A1", "#REF!"],
			['=TEXT(0.256,"0.0%")', "25.6%"],
			["=A1+A4", "#VALUE!"],
		] as const;
		const book = workbook();
		const current = book.sheets[0]!;
		current.columns = Array.from({ length: 13 }, (_, index) => ({
			label: String.fromCharCode(65 + index),
			id: String.fromCharCode(65 + index),
			width: 120,
		}));
		current.rows = Array.from({ length: 13 + cases.length }, () =>
			Array.from({ length: 13 }, () => null),
		);
		const put = (row: number, column: number, input: string) => {
			current.rows[row]![column] = { input, value: null };
		};
		["1", "2", "3", "x", ""].forEach((value, row) => put(row, 0, value));
		["TRUE", "10%", "1,000"].forEach((value, row) => put(row, 1, value));
		["abc", "Apple", "banana"].forEach((value, row) => put(row, 3, value));
		["1", "3", "5"].forEach((value, row) => put(row, 11, value));
		["a", "b", "c"].forEach((value, row) => put(row, 12, value));
		book.sheets[1]!.rows = [
			[{ input: "10", value: null }],
			[{ input: "20", value: null }],
		];
		book.sheets.push({
			id: "my-sheet",
			name: "My Sheet",
			frozenRows: 0,
			frozenColumns: 0,
			columns: [{ id: "A", label: "A", width: 120 }],
			rows: [[{ input: "hi", value: null }]],
		});
		cases.forEach(([formula], index) => put(index + 12, 8, formula));

		const evaluated = evaluateWorkbook(book);
		for (const [index, [formula, expected]] of cases.entries()) {
			expect(
				evaluated.sheets[0]!.rows[index + 12]![8]!.value,
				`PR #886 formula fixture ${formula}`,
			).toBe(expected);
		}
		expect(evaluated.sheets[0]!.rows[1]![1]!.value).toBe("10%");
		expect(evaluated.sheets[0]!.rows[2]![1]!.value).toBe("1,000");
	});

	it("recalculates formulas that read refreshed pivot rows", () => {
		const book = workbook();
		const source = book.sheets[0]!;
		source.columns = ["Region", "Revenue", "Formula"].map((label) => ({
			id: label,
			label,
			width: 120,
		}));
		source.rows = [
			[
				{ input: "North", value: null },
				{ input: "10", value: null },
				{ input: "=SUM(Pivot!B1:B2)", value: null },
			],
			[{ input: "South", value: null }, { input: "20", value: null }, null],
		];
		book.sheets.push({
			id: "pivot",
			name: "Pivot",
			frozenRows: 0,
			frozenColumns: 0,
			columns: ["Region", "Sum"].map((label) => ({
				id: label,
				label,
				width: 120,
			})),
			rows: [],
			pivot: {
				sourceSheetId: source.id,
				sourceRange: "A1:B2",
				rowField: "Region",
				columnField: "",
				valueField: "Revenue",
				aggregate: "sum",
				showRowTotals: true,
				showColumnTotals: true,
				filterField: "",
				filterValues: [],
			},
		});

		const evaluated = evaluateWorkbook(book);
		expect(evaluated.sheets[0]!.rows[0]![2]!.value).toBe(30);
		expect(evaluated.sheets[2]!.rows.map((row) => row[1]?.value)).toEqual([
			10, 20, 30,
		]);
	});
});
