import { describe, expect, it, vi } from "vite-plus/test";
import { type OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { applySheetRange } from "../../utils/sheet-range";
import { sheetCsvText } from "../../utils/sheet-csv";
import { SHEET_SERVER_SOURCE } from "./blueprint";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
function content(): Sheet {
	return {
		kind: "sheet",
		columns: ["Amount", "Double"],
		rows: [[3, 6]],
		workbook: {
			activeSheetId: "main",
			sheets: [
				{
					id: "main",
					name: "Budget",
					columns: [
						{ id: "a", label: "Amount", width: 130 },
						{ id: "b", label: "Double", width: 140 },
					],
					rows: [
						[
							{
								input: "3",
								value: 3,
								format: { bold: true, numberFormat: "currency" },
							},
							{ input: "=A1*2", value: 6 },
						],
					],
					frozenRows: 0,
					frozenColumns: 0,
				},
				{
					id: "archive",
					name: "Archive",
					columns: [{ id: "a", label: "Saved", width: 120 }],
					rows: [[{ input: "Keep", value: "Keep" }]],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};
}
function runtime(initial = content()) {
	let current = {
		output: { id: "sheet", title: "Budget" },
		revision: { revision: 2, content: initial },
	};
	const outputsRead = vi.fn(async () => structuredClone(current));
	const outputsWrite = vi.fn(
		async (
			_slot: string,
			input: { content: Sheet; expectedRevision: number },
		) => {
			if (input.expectedRevision !== current.revision.revision)
				throw new Error("Revision conflict");
			current = {
				...current,
				revision: {
					revision: current.revision.revision + 1,
					content: structuredClone(input.content),
				},
			};
		},
	);
	const outputsPatch = vi.fn(
		async (
			_slot: string,
			input: {
				expectedRevision: number;
				startRow: number;
				startColumn: number;
				cells: Sheet["rows"];
			},
		) => {
			if (input.expectedRevision !== current.revision.revision)
				throw new Error("Revision conflict");
			current = {
				...current,
				revision: {
					revision: current.revision.revision + 1,
					content: applySheetRange(
						current.revision.content,
						input.startRow,
						input.startColumn,
						input.cells,
					),
				},
			};
		},
	);
	const App = new Function(
		SHEET_SERVER_SOURCE.replace("export class App", "class App") +
			"\nreturn App;",
	)();
	const app = new App(
		new Proxy(
			{},
			{
				get() {
					throw new Error("No app content storage");
				},
			},
		),
		{
			CONFIG: { version: 1, settings: { slot: "budget" } },
			TEDIX: { outputsRead, outputsWrite, outputsPatch },
		},
	);
	return { app, outputsRead, outputsWrite, outputsPatch };
}

describe("Sheet blueprint", () => {
	it("propagates source-access denial without revealing another sheet", async () => {
		const { app, outputsRead } = runtime();
		outputsRead.mockRejectedValueOnce(
			new Error("Output source access unavailable"),
		);
		await expect(app.readSheet()).rejects.toThrow(
			"Output source access unavailable",
		);
	});
	it("exports saved active-sheet cached values with canonical CSV injection protection", async () => {
		const sheet = content();
		sheet.workbook!.sheets[0]!.rows[0]![0] = { input: "=bad", value: "=bad" };
		const { app } = runtime(sheet);
		const csv = await app.exportCsv();
		expect(csv.revision).toBe(2);
		expect(csv.text).toBe(
			sheetCsvText([
				["Amount", "Double"],
				["=bad", 6],
			]),
		);
		expect(csv.text).toBe("Amount,Double\r\n'=bad,6\r\n");
		expect(csv.text).not.toContain("Keep");
		expect(sheetCsvText([["a,b", 'a"b', "\nnext", -3, null, " @cmd"]])).toBe(
			'"a,b","a""b","\'\nnext",-3,,\' @cmd\r\n',
		);
	});
});
