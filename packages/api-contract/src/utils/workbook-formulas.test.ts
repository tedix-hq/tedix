import { expect, it } from "vite-plus/test";
import { workbookFromProjection } from "./os-output-content";
import {
	evaluateWorkbook,
	refreshWorkbookDisplayCaches,
} from "./workbook-formulas";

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
