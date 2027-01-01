import { expect, it } from "vite-plus/test";
import { workbookFromProjection } from "./os-output-content";
import {
	evaluateWorkbook,
	refreshWorkbookDisplayCaches,
} from "./workbook-formulas";

it("recalculates whole columns, whole rows and open-ended ranges as cells are added", () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: [
			"Quantity",
			"Price",
			"Total",
			"Count",
			"Price lookup",
			"Open range",
		],
		rows: [
			[
				2,
				9,
				"=SUM(A:A)",
				'=COUNTIF(A:A,">2")',
				"=VLOOKUP(3,A:B,2,FALSE)",
				"=SUM($A$2:$A)",
			],
			[3, 18],
		],
	});
	const source = workbook.sheets[0]!;
	source.name = "Supplier's data";
	const report = workbookFromProjection({
		kind: "sheet",
		columns: [
			"Whole column",
			"Whole row",
			"Open range",
			"Local row",
			"Text",
			"Missing sheet",
		],
		rows: [
			[
				"=SUM('Supplier''s data'!$A:$A)",
				"=SUM('Supplier''s data'!$2:$2)",
				"=SUM('Supplier''s data'!A2:A)",
				"=SUM(2:2)",
				'=IF(TRUE,"A:A and 2:2",SUM(A:A))',
				"=SUM(Missing!A:A)",
			],
			[4, 6],
		],
	}).sheets[0]!;
	workbook.sheets.push({ ...report, id: "report", name: "Report" });

	const totals = () =>
		evaluateWorkbook(workbook).sheets.map((sheet) =>
			sheet.rows[0]?.map((cell) => cell?.value),
		);
	expect(totals()).toEqual([
		[2, 9, 5, 1, 18, 3],
		[5, 21, 3, 10, "A:A and 2:2", "#REF!"],
	]);
	source.rows.push([{ input: "5", value: 5 }]);
	expect(totals()).toEqual([
		[2, 9, 10, 2, 18, 8],
		[10, 21, 8, 10, "A:A and 2:2", "#REF!"],
	]);
});

it("uses the referenced sheet's balance filter and skips hidden errors and nested subtotals", () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Amount", "Paid", "Included"],
		rows: [
			["Amount", "Paid", "Included"],
			[12, 5, 4],
			[25, "=A3", "=1/0"],
			[7, 0, 7],
			[30, 0, "=SUBTOTAL(9,C2:C2)"],
		],
	});
	const source = workbook.sheets[0]!;
	source.name = "Supplier's data";
	source.filter = {
		row: 0,
		endRow: 4,
		columns: [0, 1, 2],
		criteria: {},
		conditions: { "0": { kind: "openBalance", paidColumn: 1 } },
		rowOrder: [1, 2, 3, 4],
		sort: null,
	};
	source.hiddenRows = [3];
	const report = workbookFromProjection({
		kind: "sheet",
		columns: ["All visible from filter", "Also skip manually hidden"],
		rows: [
			[
				"=1+SUBTOTAL(9,'Supplier''s data'!$C$2:$C$5)",
				"=IFERROR(SUBTOTAL(109,'Supplier''s data'!C2:C5),99)",
			],
		],
	}).sheets[0]!;
	workbook.sheets.push({ ...report, id: "report", name: "Report" });

	const totals = () =>
		evaluateWorkbook(workbook).sheets[1]?.rows[0]?.map((cell) => cell?.value);
	expect(totals()).toEqual([12, 4]);
	delete source.filter;
	expect(totals()).toEqual(["#DIV/0!", 99]);
});

it("passes date formats through cross-sheet references and selected branches", () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Due date"],
		rows: [[null], ["=DATE(2026,11,15)"]],
	});
	const source = workbook.sheets[0]!;
	source.name = "Invoices";
	source.rows[0] = [
		{ input: "", value: null, format: { numberFormat: "date" } },
	];
	const report = workbookFromProjection({
		kind: "sheet",
		columns: ["Blank offset", "Date offset", "Day count", "Year"],
		rows: [
			[
				"=Invoices!A1+1",
				"=SWITCH(Invoices!A1+0,0,250,IFNA(Invoices!A2+1,0))",
				"=SUM(Invoices!A1:A2)",
				"=YEAR(Invoices!A2)",
			],
		],
	}).sheets[0]!;
	workbook.sheets.push({ ...report, id: "report", name: "Report" });

	for (const calculate of [evaluateWorkbook, refreshWorkbookDisplayCaches]) {
		const cells = () =>
			calculate(workbook).sheets[1]!.rows[0]!.map((cell) => [
				cell?.value,
				cell?.valueFormat,
			]);
		expect(cells()).toEqual([
			[1, undefined],
			[250, undefined],
			[46341, undefined],
			[2026, undefined],
		]);
		source.rows[0] = [
			{ input: "1", value: 1, format: { numberFormat: "date" } },
		];
		expect(cells()).toEqual([
			[2, "date"],
			[46342, "date"],
			[46342, undefined],
			[2026, undefined],
		]);
		source.rows[0] = [
			{ input: "", value: null, format: { numberFormat: "date" } },
		];
	}
});

it.each<[string, number, ("date" | "datetime")?]>([
	["=A1+B1-C1", 46343, "date"],
	["=A1+(B1-C1)", 46343, "date"],
	["=B1-C1+A1", 46343, "date"],
	["=A1-(C1-B1)", 46343, "date"],
	["=A1+B1", 92679],
	["=A1-B1", 3],
	["=2-A1", -46339],
	["=D1+A1", 46345, "date"],
	["=A1-D1", 46337, "date"],
	["=A1+B1+C1-2", 139013],
	["=A1+B1-C1-D1", 46339, "date"],
	["=D1+(A1-C1)+B1", 46347, "date"],
	["=D1-(C1-A1)+B1", 46347, "date"],
	["=A1+B1-(C1+A1)", 2],
	["=2-(A1+B1)+C1", -46341],
	["=A1+E1+B1-C1", 46343, "date"],
	["=Z1-(B1-(A1+C1))", 46339, "date"],
	["=E1+Z1+2-1", 1],
	["=4+3-(2+1)", 4],
	["=2+A1+B1-C1", 46345, "date"],
	["=-(B1-C1)+A1", 46339, "date"],
	["=-(B1-(A1+C1))", 46339, "date"],
	["=F1-C1", 46343],
	["=A1+H1-C1", 46343.5, "datetime"],
	["=A1+H1-H1", 46341, "date"],
	["=A1+0.5", 46341.5, "datetime"],
	["=A1*2-B1", 46344],
	["=DATE(2026,11,15)+DATE(2026,11,12)-DATE(2026,11,10)", 46343, "date"],
])("evaluates %s with the final date count", (input, value, valueFormat) => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: [
			"First",
			"Second",
			"Third",
			"Offset",
			"Blank",
			"Sum",
			"Result",
			"Time",
		],
		rows: [
			[
				"=DATE(2026,11,15)",
				46338,
				"=DATE(2026,11,10)",
				4,
				null,
				"=A1+B1",
				input,
				46338.5,
			],
		],
	});
	const row = workbook.sheets[0]!.rows[0]!;
	row[1] = { ...row[1]!, format: { numberFormat: "date" } };
	row[4] = { input: "", value: null, format: { numberFormat: "date" } };
	row[6] = { ...row[6]!, format: { numberFormat: "automatic" } };
	row[7] = { ...row[7]!, format: { numberFormat: "datetime" } };

	for (const calculate of [evaluateWorkbook, refreshWorkbookDisplayCaches]) {
		const result = calculate(workbook).sheets[0]!.rows[0]![6];
		expect([result?.value, result?.valueFormat]).toEqual([value, valueFormat]);
	}
});
