import assert from "node:assert/strict";
import type { OsWorkbookCell } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	formatWorkbookNumber,
	spreadsheetSerial,
} from "@tedix/api-contract/utils/workbook-number-format";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const firstDate = spreadsheetSerial(new Date("2026-12-28T00:00:00Z"));
const dateFormat = { numberFormat: "date" } as const;
const text = (value: string) => ({ input: value, value });
const rows: OsWorkbookCell[][] = [
	["Date", "Notes", "Shift"].map(text),
	[
		{ input: "2026-12-28", value: firstDate, format: dateFormat },
		{ ...text("Call before shift"), format: { bold: true } },
		text("Early"),
	],
	[
		{ input: "=A2+1", value: firstDate + 1, format: dateFormat },
		text("Bring keys"),
		text("Late"),
	],
	[text("2026-12-30"), text("Cover desk"), text("Early")],
];

for (const width of [1280, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: phone ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["A", "B", "C"],
			rows: rows.map((row) => row.map((cell) => cell.value)),
			workbook: {
				activeSheetId: "shift-plan",
				sheets: [
					{
						id: "shift-plan",
						name: "Shift plan",
						columns: ["A", "B", "C"].map((label) => ({
							id: `column-${label}`,
							label,
							gridLabel: true,
							width: 96,
						})),
						rows,
						frozenRows: 0,
						frozenColumns: 0,
					},
				],
			},
		},
	});
	try {
		const { frame, page } = await tabs.open();
		const activate = (target: Locator) =>
			phone ? target.tap() : target.click();
		const dialog = frame.getByRole("dialog", { name: "Duplicate sheet" });
		const cell = (row: number, column: number) =>
			frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
		for (const week of [2, 3]) {
			await activate(frame.getByRole("button", { name: "More actions" }));
			await activate(frame.getByRole("menuitem", { name: "Duplicate sheet" }));
			assert(await dialog.isVisible());
			const box = await dialog.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			const dates = dialog.getByRole("checkbox", {
				name: "Move dates forward by 1 week",
			});
			const notes = dialog.getByRole("checkbox", { name: "B — Notes" });
			assert.equal(await dates.isChecked(), false);
			assert.equal(await notes.isChecked(), false);
			assert(
				await dialog
					.getByRole("checkbox", { name: "Keep the first row" })
					.isChecked(),
			);
			await activate(dates);
			await activate(notes);
			const saved = tabs.waitForSave(
				page,
				(content) =>
					(content as { workbook?: { sheets: unknown[] } }).workbook?.sheets
						.length === week,
			);
			await activate(
				dialog.getByRole("button", { name: "Duplicate", exact: true }),
			);
			await saved;
			const name = "Shift plan" + " copy".repeat(week - 1);
			await frame
				.getByRole("tab", { name, exact: true, selected: true })
				.waitFor();
			const sheets = (await tabs.saved()).content.workbook.sheets;
			assert.equal(sheets[0].rows[1][1].input, "Call before shift");
			assert.equal(sheets[0].rows[2][0].input, "=A2+1");
			const copy = sheets[week - 1];
			assert.equal(copy.rows[0][1].input, "Notes");
			assert.equal(copy.rows[1][1].value, null);
			assert.equal(copy.rows[1][1].format.bold, true);
			assert.equal(copy.rows[2][2].input, "Late");
			for (const row of [1, 2]) {
				const value = firstDate + (week - 1) * 7 + row - 1;
				assert.equal(copy.rows[row][0].input, String(value));
				assert.equal(
					(await cell(row, 0).innerText()).trim(),
					formatWorkbookNumber(
						{ input: String(value), value, format: dateFormat },
						{ locale: "en-US" },
					),
				);
			}
			assert.equal(
				(await cell(3, 0).innerText()).trim(),
				week === 2 ? "2027-01-06" : "2027-01-13",
			);
			assert.equal((await cell(1, 1).innerText()).trim(), "");
		}
		console.log(
			`Sheet duplicate at ${width}px: weeks two and three saved and displayed, notes cleared`,
		);
	} finally {
		await tabs.stop();
	}
}
