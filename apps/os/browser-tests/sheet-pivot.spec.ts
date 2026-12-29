import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const expenses = [
	["Meals", "Ada", 1],
	["Meals", "Ben", 2],
	["Travel", "Ada", 3],
	["Travel", "Ben", 4],
] as const;
const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: [..."ABCDEFGHIJKL"],
		rows: [
			["ID", "Date", "Category", "Person", "Amount", "Notes"],
			...Array.from({ length: 500 }, (_, index) => [
				index + 1,
				"2026-12-01",
				...expenses[index % expenses.length]!,
			]),
		],
	},
});
try {
	const { frame, page } = await tabs.open();
	await page.setViewportSize({ width: 1024, height: 800 });
	const range = frame.getByRole("textbox", { name: "Cell or range" });
	const openPivot = async () => {
		await frame.getByRole("button", { name: "More actions" }).click();
		await frame
			.getByRole("menuitem", {
				name: "Summarize the selection in a pivot table",
			})
			.click();
	};
	const dialog = frame.getByRole("dialog", { name: "Create pivot table" });
	const headers = dialog.getByRole("checkbox", {
		name: "First row contains headers",
	});
	const row = dialog.getByLabel("Row field");
	const column = dialog.getByLabel("Column field (optional)");
	const value = dialog.getByLabel("Value field");
	const aggregate = dialog.getByLabel("Summarize by");
	const create = () =>
		dialog.getByRole("button", { name: "Create pivot" }).click();
	const selectRange = async (text: string) => {
		await range.fill(text);
		await range.press("Enter");
	};
	const savedSheet = async () => (await tabs.saved()).content as SheetContent;
	const waitForPivot = (name: string) =>
		tabs.waitForSave(page, (content) =>
			Boolean(
				(content as SheetContent).workbook?.sheets.some(
					(sheet) => sheet.name === name,
				),
			),
		);

	await selectRange("A1:L501");
	await openPivot();
	assert.equal(await row.inputValue(), "");
	assert.equal(await value.inputValue(), "");
	await row.selectOption({ label: "Category · C" });
	await column.selectOption({ label: "Person · D" });
	await value.selectOption({ label: "Amount · E" });
	const summed = waitForPivot("Pivot");
	await create();
	await summed;
	await frame.getByRole("tab", { name: "Pivot", selected: true }).waitFor();
	let saved = await savedSheet();
	assert.deepEqual(saved.columns, ["Category", "Ada", "Ben", "Grand Total"]);
	assert.deepEqual(saved.rows, [
		["Meals", 125, 250, 375],
		["Travel", 375, 500, 875],
		["Grand Total", 500, 750, 1250],
	]);

	await frame.getByRole("tab", { name: "Sheet1" }).click();
	await selectRange("C1:E501");
	await openPivot();
	await row.selectOption({ label: "Category · C" });
	await value.selectOption({ label: "Amount · E" });
	await headers.uncheck();
	assert.equal(await row.locator("option:checked").textContent(), "C");
	assert.equal(await value.locator("option:checked").textContent(), "E");
	assert.equal(await column.inputValue(), "");
	await aggregate.selectOption("count");
	const counted = waitForPivot("Pivot 2");
	await create();
	await counted;
	saved = await savedSheet();
	assert.deepEqual(saved.columns, ["C", "Count"]);
	assert.deepEqual(saved.rows, [
		["Category", 1],
		["Meals", 250],
		["Travel", 250],
		["Grand Total", 501],
	]);

	await frame.getByRole("tab", { name: "Sheet1" }).click();
	await selectRange("E2");
	const formula = frame.getByRole("textbox", { name: "Formula bar" });
	const refreshed = tabs.waitForSave(
		page,
		(content) =>
			(content as SheetContent).workbook?.sheets.find(
				(sheet) => sheet.name === "Pivot",
			)?.rows[0]?.[1]?.value === 135,
	);
	await formula.fill("11");
	await formula.press("Enter");
	await refreshed;
	console.log(
		"PASS Sheet pivot: selected fields, optional columns, Sum and Count, header selection, and refresh after a source edit",
	);
} finally {
	await tabs.stop();
}
