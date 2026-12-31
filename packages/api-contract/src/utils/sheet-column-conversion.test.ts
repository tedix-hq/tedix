import { describe, expect, it } from "vite-plus/test";
import { applySheetColumnConversion } from "./sheet-column-conversion";
import { projectWorkbook } from "./workbook-literals";

const sheetWith = (texts: string[]) =>
	projectWorkbook({
		activeSheetId: "s",
		sheets: [
			{
				id: "s",
				name: "Sheet",
				columns: [
					{ id: "a", label: "A", gridLabel: true, width: 120 },
					{ id: "b", label: "B", gridLabel: true, width: 120 },
				],
				rows: texts.map((text, row) => [
					{ input: `row ${row}`, value: `row ${row}` },
					{ input: text, value: text, format: { numberFormat: "text" } },
				]),
			},
		],
	});

describe("applySheetColumnConversion", () => {
	it("converts like the button: date format set, unclear values unchanged and named by cell", () => {
		const convert = (texts: string[], format: "de-DE" | "dmy") => {
			const { content, conversion } = applySheetColumnConversion(
				sheetWith(texts),
				{ column: 1, format, firstRowIsHeader: false },
			);
			const [sheet] = content.workbook.sheets;
			return {
				conversion,
				added: sheet!.rows.map((row) => row[2]),
				kept: sheet!.rows.map((row) => row[1]?.input),
			};
		};

		const amounts = convert(["1.234", "12,50", "nope"], "de-DE");
		expect(amounts.added.map((cell) => cell?.value ?? null)).toEqual([
			null,
			12.5,
			null,
		]);
		expect(amounts.conversion.unchanged).toEqual([
			{ cell: "B1", text: "1.234", reason: "ambiguous" },
			{ cell: "B3", text: "nope", reason: "invalid" },
		]);

		const dates = convert(["03/07/2025", "15/07/2025", "31/02/2027"], "dmy");
		expect(dates.added[1]).toMatchObject({
			input: "2025-07-15",
			format: { numberFormat: "date" },
		});
		expect(dates.conversion.unchanged.map(({ cell }) => cell)).toEqual([
			"B1",
			"B3",
		]);
		expect(dates.kept).toEqual(["03/07/2025", "15/07/2025", "31/02/2027"]);
	});
});
