import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { unzipSync } from "fflate";
import { expect, it } from "vite-plus/test";
import { buildOsSheetCsv } from "./os-output-csv";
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

it("sums typed durations without wrapping and preserves the total in CSV and XLSX", async () => {
	const hours = structuredClone(body);
	hours.workbook.sheets[0]!.rows = [
		[{ input: "8:30", value: "8:30" }],
		[{ input: "7:45", value: "7:45" }],
		[{ input: "24:00", value: "24:00" }],
		[{ input: "9:00", value: "9:00", format: { numberFormat: "time" } }],
		[{ input: "Notes", value: "Notes" }],
		[{ input: "=SUM(A1:A2)", value: 0 }],
		[{ input: "=SUM(A3:A6)", value: 0 }],
		[{ input: "=SUM(A1:A2,1)", value: 1 }],
		[{ input: "=(A1+A2)*24", value: 16.25 }],
	];
	const rows = evaluateWorkbook(hours.workbook).sheets[0]!.rows;
	const shown = rows.map(([cell]) =>
		formatWorkbookNumber(cell ?? null, hours.workbook),
	);
	expect(shown.slice(0, 7)).toEqual([
		"8:30",
		"7:45",
		"24:00",
		"9:00",
		"Notes",
		"16:15",
		"40:15",
	]);
	expect(rows[7]![0]).toMatchObject({ value: 1 + 975 / 1440 });
	expect(rows[7]![0]?.valueFormat).toBeUndefined();
	expect(rows[8]![0]?.value).toBeCloseTo(16.25);

	// Export the older saved revision directly, without first opening/editing it.
	const csv = new TextDecoder().decode((await buildOsSheetCsv(hours)).bytes);
	expect(csv.split("\r\n").slice(1, 8)).toEqual(shown.slice(0, 7));
	const zip = unzipSync(await buildOsOutputOfficeExport("xlsx", hours, "C1"));
	const cells = new TextDecoder().decode(zip["xl/worksheets/sheet1.xml"]);
	const styles = new TextDecoder().decode(zip["xl/styles.xml"]);
	expect(styles).toContain('formatCode="[h]:mm"');
	expect(cells).toMatch(/<c r="A2" s="\d+"><v>0\.3541666666666667<\/v><\/c>/);
	expect(cells).toMatch(/<c r="A5" s="\d+" t="inlineStr"[^]*?9:00<\/t>/);
	const total =
		/<c r="A8" s="(\d+)"><f>SUM\(A4:A7\)<\/f><v>([^<]+)<\/v><\/c>/.exec(cells);
	expect(total).not.toBeNull();
	expect(Number(total?.[2]) * 1440).toBeCloseTo(2415);
	expect(cells).toMatch(new RegExp(`<c r="A2" s="${total?.[1]}"`));
});
