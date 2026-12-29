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

it("exports already-saved ISO date inputs as numeric dates only with Date formatting", async () => {
	const dates = structuredClone(body);
	const sheet = dates.workbook.sheets[0]!;
	const input = "2026-12-02";
	sheet.rows = [
		[{ input, value: input, format: { numberFormat: "date" } }],
		[{ input, value: input, format: { numberFormat: "text" } }],
		[{ input, value: input }],
		[
			{
				input: "1900-02-29",
				value: "1900-02-29",
				format: { numberFormat: "date" },
			},
		],
	];
	const zip = unzipSync(await buildOsOutputOfficeExport("xlsx", dates, "C1"));
	const cells = new TextDecoder().decode(zip["xl/worksheets/sheet1.xml"]);
	expect(cells).toMatch(/<c r="A2" s="\d+"><v>46358<\/v><\/c>/);
	expect(cells).toMatch(/<c r="A3" s="\d+" t="inlineStr"[^]*?2026-12-02<\/t>/);
	expect(cells).toMatch(/<c r="A4" t="inlineStr"[^]*?2026-12-02<\/t>/);
	expect(cells).toMatch(/<c r="A5" s="\d+" t="inlineStr"[^]*?1900-02-29<\/t>/);
});
