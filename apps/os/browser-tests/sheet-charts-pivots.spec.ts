import assert from "node:assert/strict";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-workspaces";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: someone selects Sheet data, saves charts, and creates a read-only
// pivot table with the correct grouped totals.
const cell = (input: string | number) => ({
	input: String(input),
	value: input,
});
const rows = [
	[cell("North"), cell("Web"), cell(10)],
	[cell("North"), cell("Retail"), cell(5)],
	[cell("South"), cell("Web"), cell(-3)],
	[cell("South"), cell("Retail"), cell(8)],
	[cell("South"), cell("Retail"), cell(0)],
];
const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "td[data-row]",
	content: {
		kind: "sheet",
		columns: ["Region", "Channel", "Revenue"],
		rows: rows.map((row) => row.map((item) => item.value)),
		workbook: {
			activeSheetId: "sales",
			sheets: [
				{
					id: "sales",
					name: "Sales",
					columns: ["Region", "Channel", "Revenue"].map((label) => ({
						id: label,
						label,
						width: 120,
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
	const tab = await tabs.open();
	const frame = tab.frame;
	const range = frame.getByRole("textbox", { name: "Cell or range" });
	await range.fill("A1:C4");
	await range.press("Enter");

	await frame.getByRole("button", { name: "More actions" }).click();
	await frame
		.getByRole("menuitem", { name: "Add a chart for the selection" })
		.click();
	const chart = frame.locator(".sheet-chart");
	await chart.waitFor();
	await Promise.all([
		tabs.waitForSave(tab.page, (content) => {
			const workbook = (content as Extract<OsOutputContent, { kind: "sheet" }>)
				.workbook;
			return workbook?.sheets[0]?.charts?.[0]?.type === "stackedBar";
		}),
		chart.getByLabel("Chart type").selectOption("stackedBar"),
	]);
	const widths = await chart
		.locator("svg rect")
		.evaluateAll((rects) =>
			rects.map((rect) => Number(rect.getAttribute("width"))),
		);
	assert.equal(widths.length, 4);
	assert(
		widths.every((width) => width > 0),
		"positive and negative bars render",
	);
	await range.fill("A4:C5");
	await range.press("Enter");
	await frame.getByRole("button", { name: "More actions" }).click();
	await frame
		.getByRole("menuitem", { name: "Add a chart for the selection" })
		.click();
	const pieChart = frame.locator(".sheet-chart").last();
	await Promise.all([
		tabs.waitForSave(tab.page, (content) => {
			const workbook = (content as Extract<OsOutputContent, { kind: "sheet" }>)
				.workbook;
			return workbook?.sheets[0]?.charts?.[1]?.type === "pie";
		}),
		pieChart.getByLabel("Chart type").selectOption("pie"),
	]);
	await pieChart.locator("svg circle").waitFor();
	assert.equal(await pieChart.locator("svg path").count(), 0);

	await range.fill("A1:C4");
	await range.press("Enter");
	await frame.getByRole("button", { name: "More actions" }).click();
	await Promise.all([
		tabs.waitForSave(tab.page, (content) => {
			const workbook = (content as Extract<OsOutputContent, { kind: "sheet" }>)
				.workbook;
			return workbook?.sheets.some((sheet) => !!sheet.pivot) ?? false;
		}),
		frame
			.getByRole("menuitem", {
				name: "Summarize the selection in a pivot table",
			})
			.click(),
	]);
	await frame.locator('table[aria-readonly="true"]').waitFor();
	const saved = (await tabs.saved()).content as Extract<
		OsOutputContent,
		{ kind: "sheet" }
	>;
	const pivot = saved.workbook?.sheets.find((sheet) => sheet.pivot);
	assert(pivot);
	assert.deepEqual(
		pivot.rows.map((row) => row.map((item) => item?.value)),
		[
			["North", 5, 10, 15],
			["South", 8, -3, 5],
			["Grand Total", 13, 7, 20],
		],
	);
	console.log("Sheet chart and pivot browser verification passed");
} finally {
	await tabs.stop();
}
