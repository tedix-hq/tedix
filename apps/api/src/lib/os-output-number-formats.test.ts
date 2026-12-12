import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { unzipSync } from "fflate";
import { expect, it } from "vite-plus/test";
import { buildOsOutputOfficeExport } from "./os-output-office";

const body: OsOutputContent = {
	kind: "sheet",
	columns: ["Value"],
	rows: [["0012"], ["=1+2"]],
	workbook: {
		locale: "de-DE",
		currency: "EUR",
		activeSheetId: "s",
		sheets: [
			{
				id: "s",
				name: "Formats",
				columns: [{ id: "v", label: "Value", width: 120 }],
				rows: [
					[{ input: "0012", value: "0012", format: { numberFormat: "text" } }],
					[{ input: "=1+2", value: "=1+2", format: { numberFormat: "text" } }],
				],
				frozenRows: 0,
				frozenColumns: 0,
			},
		],
	},
};

it("keeps leading zeros and formula-like plain text literal in XLSX", async () => {
	const zip = unzipSync(await buildOsOutputOfficeExport("xlsx", body, "C1"));
	const cells = new TextDecoder().decode(zip["xl/worksheets/sheet1.xml"]);
	expect(cells).toContain("0012");
	expect(cells).toContain("=1+2");
	expect(cells).not.toContain("<f>");
});
