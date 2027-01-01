import { expect, it } from "vite-plus/test";
import { workbookFromProjection } from "./os-output-content";
import { evaluateWorkbook } from "./workbook-formulas";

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
