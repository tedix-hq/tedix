import { describe, expect, it, vi } from "vite-plus/test";
import {
	OsOutputContentSchema,
	type OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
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
					id: "archive",
					name: "Archive",
					columns: [{ id: "a", label: "Saved", width: 120 }],
					rows: [[{ input: "Keep", value: "Keep" }]],
					frozenRows: 0,
					frozenColumns: 0,
				},
				{
					id: "main",
					name: "Budget",
					columns: [
						{ id: "a", label: "Amount", width: 130 },
						{ id: "b", label: "Double", width: 140 },
					],
					rows: [
						[
							{ input: "=bad", value: "=bad" },
							{ input: "=A1*2", value: 6 },
						],
					],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};
}
function runtime() {
	let saved = content();
	const outputsRead = vi.fn(async () => ({
		output: { id: "sheet", title: "Budget" },
		revision: { revision: 2, content: saved },
	}));
	const outputsWrite = vi.fn(
		async (
			_slot: string,
			input: { content: Sheet; expectedRevision: number },
		) => {
			const parsed = OsOutputContentSchema.parse(input.content);
			if (parsed.kind !== "sheet") throw new Error("Expected sheet content");
			saved = parsed;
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
			TEDIX: { outputsRead, outputsWrite },
		},
	);
	return { app, outputsRead, outputsWrite };
}

describe("Sheet blueprint", () => {
	it("propagates source-access denial without revealing another sheet", async () => {
		const { app, outputsRead } = runtime();
		const denial = new Error("Output source access unavailable");
		outputsRead.mockRejectedValueOnce(denial);
		await expect(app.readSheet()).rejects.toBe(denial);
	});
	it("can designate a date column through the revision-guarded sheet tool", async () => {
		const { app, outputsWrite } = runtime();
		const workbook = content();
		workbook.workbook!.sheets[1]!.columns[0]!.dateValidation = "afterHeader";
		const result = await app.replaceSheet({
			content: workbook,
			expectedRevision: 2,
		});
		expect(outputsWrite).toHaveBeenCalledWith("budget", {
			content: workbook,
			expectedRevision: 2,
		});
		expect(
			result.revision.content.workbook.sheets[1].columns[0].dateValidation,
		).toBe("afterHeader");
	});
	it("exports saved active-sheet cached values with canonical CSV injection protection", async () => {
		const { app } = runtime();
		const csv = await app.exportCsv();
		expect(csv.revision).toBe(2);
		expect(csv.text).toBe("Amount,Double\r\n'=bad,6\r\n");
		expect(sheetCsvText([["a,b", 'a"b', "\nnext", -3, null, " @cmd"]])).toBe(
			'"a,b","a""b","\'\nnext",-3,,\' @cmd\r\n',
		);
		const workbook = content();
		workbook.workbook.sheets[1]!.rows = [
			[
				{ input: "8:30", value: 510 / 1440 },
				{ input: "=SUM(A1:A2)", value: 2415 / 1440, valueFormat: "duration" },
			],
			[{ input: "31:45", value: 1905 / 1440 }],
		];
		await app.replaceSheet({ content: workbook, expectedRevision: 2 });
		expect((await app.exportCsv()).text).toBe(
			"Amount,Double\r\n8:30,40:15\r\n31:45,\r\n",
		);
	});
});
