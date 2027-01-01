import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const expenses = [
	["Meals", "Ada", 1],
	["Meals", "Ben", 2],
	["Travel", "Ada", 3],
	["Travel", "Ben", 4],
] as const;
const invoices = [
	["Aster", "EUR", 275.65],
	["Aster", "USD", 200.5],
	["Birch", "EUR", 100],
] as const;
const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: [..."ABCDEFGHIJKL"],
		rows: [
			[
				"ID",
				"Date",
				"Category",
				"Person",
				"Amount",
				"Notes",
				"Customer",
				"Currency",
				"Balance",
				"Theme",
				"Team",
				"Response",
			],
			...Array.from({ length: 500 }, (_, index) => {
				const [category, person, amount] = expenses[index % expenses.length]!;
				// The last two Ada travel expenses leave a noisy Travel row total.
				const cost = index === 490 ? 3.1 : index === 494 ? 3.2 : amount;
				return [
					index + 1,
					"2026-12-01",
					category,
					person,
					cost,
					null,
					...(invoices[index] ?? [null, null, null]),
					...(index < 60
						? [
								index % 2 ? "Support" : "Access",
								index % 4 < 2 ? "Alpha" : "Operations",
								`Response ${index + 1}`,
							]
						: index === 60
							? ["Access", "Design", null]
							: []),
				];
			}),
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
				name: "Add pivot table",
			})
			.click();
	};
	const dialog = frame.getByRole("dialog", { name: "Create pivot table" });
	const headers = dialog.getByRole("checkbox", {
		name: "First row contains headers",
	});
	const row = dialog.getByLabel("Group rows by");
	const column = dialog.getByLabel("Split into columns by (optional)");
	const value = dialog.getByLabel("Values to summarize");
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
		["Travel", 375.3, 500, 875.3000000000001],
		["Grand Total", 500.3, 750, 1250.3],
	]);
	await selectRange("D2");
	assert.equal(
		await frame
			.getByRole("gridcell", { name: /^D2:/ })
			.locator("output")
			.textContent(),
		"875.3",
	);
	const copied = await frame.getByRole("grid").evaluate((grid) => {
		const clipboardData = new DataTransfer();
		grid.dispatchEvent(
			new ClipboardEvent("copy", {
				clipboardData,
				bubbles: true,
				cancelable: true,
			}),
		);
		return clipboardData.getData("text/plain");
	});
	assert.equal(copied, "875.3");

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

	const combine = dialog.getByRole("checkbox", {
		name: "Combine currencies in totals (no conversion)",
	});
	const openInvoicePivot = async () => {
		await frame.getByRole("tab", { name: "Sheet1" }).click();
		await selectRange("G1:I4");
		await openPivot();
		await row.selectOption({ label: "Customer · G" });
		await column.selectOption({ label: "Currency · H" });
		await value.selectOption({ label: "Balance · I" });
		assert.equal(await combine.isChecked(), false);
	};
	let previousBalance = 200.5;
	for (const [width, name, balanceAfterPayment] of [
		[1024, "Pivot 3", 150.5],
		[375, "Pivot 4", 125.5],
	] as const) {
		await page.setViewportSize({ width, height: 800 });
		await openInvoicePivot();
		const created = waitForPivot(name);
		await create();
		await created;
		saved = await savedSheet();
		assert.deepEqual(saved.columns, ["Customer", "EUR", "USD"]);
		assert.deepEqual(saved.rows, [
			["Aster", 275.65, previousBalance],
			["Birch", 100, 0],
			["Total by currency", 375.65, previousBalance],
		]);

		await frame.getByRole("tab", { name: "Sheet1" }).click();
		await selectRange("I3");
		const updated = tabs.waitForSave(
			page,
			(content) =>
				(content as SheetContent).workbook?.sheets.find(
					(sheet) => sheet.name === name,
				)?.rows[2]?.[2]?.value === balanceAfterPayment,
		);
		await formula.fill(String(balanceAfterPayment));
		await formula.press("Enter");
		await updated;
		await frame.getByRole("tab", { name, exact: true }).click();
		const sheet = (await savedSheet()).workbook?.sheets.find(
			(sheet) => sheet.name === name,
		);
		assert.deepEqual(
			sheet?.columns.map(({ label }) => label),
			["Customer", "EUR", "USD"],
		);
		assert.deepEqual(
			sheet?.rows.map((row) => row.map((cell) => cell?.value)),
			[
				["Aster", 275.65, balanceAfterPayment],
				["Birch", 100, 0],
				["Total by currency", 375.65, balanceAfterPayment],
			],
		);
		await frame
			.getByRole("gridcell", { name: /^C3:/ })
			.filter({ hasText: String(balanceAfterPayment) })
			.waitFor();
		previousBalance = balanceAfterPayment;
	}

	await openInvoicePivot();
	await combine.check();
	const combined = waitForPivot("Pivot 5");
	await create();
	await combined;
	saved = await savedSheet();
	assert.deepEqual(saved.columns, ["Customer", "EUR", "USD", "Grand Total"]);
	assert.deepEqual(saved.rows, [
		["Aster", 275.65, 125.5, 401.15],
		["Birch", 100, 0, 100],
		["Grand Total", 375.65, 125.5, 501.15],
	]);

	await frame.getByRole("tab", { name: "Sheet1" }).click();
	await selectRange("J1:L62");
	await openPivot();
	await row.selectOption({ label: "Theme · J" });
	await column.selectOption({ label: "Team · K" });
	await value.selectOption({ label: "Response · L" });
	await aggregate.selectOption("count");
	const survey = waitForPivot("Pivot 6");
	await create();
	await survey;
	await frame.getByRole("tab", { name: "Pivot 6", selected: true }).waitFor();
	const savedSurvey = await tabs.saved();
	const pivot = (savedSurvey.content as SheetContent).workbook.sheets.find(
		(sheet) => sheet.name === "Pivot 6",
	)!;
	const details = frame.getByRole("dialog", { name: "Rows behind the count" });
	const sourceRows = frame.getByRole("button", { name: "View source rows" });
	const displayRows = () =>
		details
			.locator("tbody tr")
			.evaluateAll((rows) =>
				rows.map((row) => Array.from(row.children, (cell) => cell.textContent)),
			);
	const checkRows = async (address: string, expected: number[]) => {
		await selectRange(address);
		await sourceRows.click();
		const actual = [];
		do {
			actual.push(...(await displayRows()));
			const next = details.getByRole("button", { name: "Next rows" });
			if (!(await next.isEnabled())) break;
			await next.click();
		} while (true);
		assert.deepEqual(
			actual,
			expected.map((i) => [
				String(i + 2),
				i % 2 ? "Support" : "Access",
				i % 4 < 2 ? "Alpha" : "Operations",
				`Response ${i + 1}`,
			]),
			address,
		);
		assert.match(
			await details.innerText(),
			new RegExp(`J1:L62 · Revision ${savedSurvey.revision}`),
		);
		await details.getByRole("button", { name: "Close", exact: true }).click();
	};
	const responses = Array.from({ length: 60 }, (_, index) => index);
	for (const width of [1024, 375]) {
		await page.setViewportSize({ width, height: 800 });
		await checkRows(
			"B1",
			responses.filter((i) => i % 4 === 0),
		);
		await checkRows("C1", []);
		await checkRows(
			"E1",
			responses.filter((i) => i % 2 === 0),
		);
		await checkRows(
			"B3",
			responses.filter((i) => i % 4 < 2),
		);
		await checkRows("E3", responses);
		assert.equal((await tabs.saved()).id, savedSurvey.id);
	}

	const agentRead = await page.request.post(
		new URL("/api/rpc/osWorkspaces/outputs/get", page.url()).href,
		{
			data: {
				json: {
					outputId: tabs.outputId,
					pivotCount: {
						sheetId: pivot.id,
						row: 2,
						column: 4,
						revision: savedSurvey.revision,
						offset: 50,
					},
				},
			},
		},
	);
	assert(agentRead.ok(), await agentRead.text());
	const { pivotCountRows } = (await agentRead.json()).json;
	assert.equal(pivotCountRows.count, 60);
	assert.equal(pivotCountRows.revision, savedSurvey.revision);
	assert.equal(pivotCountRows.nextOffset, null);
	assert.deepEqual(
		pivotCountRows.rows.map(
			({ rowNumber }: { rowNumber: number }) => rowNumber,
		),
		responses.slice(50).map((i) => i + 2),
	);
	console.log(
		"PASS Sheet pivot: currency totals and payment updates; exact drill-down rows, zero counts, both subtotals and 60-response grand total at 1024 px and 375 px; matching fixture API rows and unchanged revision",
	);
} finally {
	await tabs.stop();
}
