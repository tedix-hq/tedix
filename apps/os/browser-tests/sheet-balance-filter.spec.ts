import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

for (const width of [1280, 375]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: width === 375 ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["A", "B", "C"],
			rows: [
				["Due", "Amount", "Paid"],
				["2026-12-30", 100, 25],
				["2026-12-31", 100, 0],
				["2027-01-01", 100, 0],
				["2026-11-30", 100, 100],
				["2026-02-30", 100, null],
				[null, 100, 0],
				...Array.from({ length: 54 }, () => ["2026-12-01", 10, 12]),
			],
		},
	});
	try {
		const { frame, page } = await tabs.open();
		const activate = (target: Locator) =>
			width === 375 ? target.tap() : target.click();
		const range = frame.getByRole("textbox", { name: "Cell or range" });
		await range.fill("A1:C61");
		await range.press("Enter");
		await activate(frame.getByRole("button", { name: "More actions" }));
		await activate(
			frame.getByRole("menuitem", { name: "Create a shared filter" }),
		);
		const mode = frame.getByLabel("Filter by", { exact: true });
		const apply = frame.getByRole("button", { name: "Apply", exact: true });
		await activate(frame.getByRole("button", { name: "Filter column A" }));
		await mode.selectOption("dateBefore");
		await frame.getByLabel("Cutoff date", { exact: true }).fill("2026-12-31");
		await activate(apply);
		await activate(frame.getByRole("button", { name: "Filter column B" }));
		await mode.selectOption("openBalance");
		await frame.getByLabel(/^More than/).selectOption("2", { timeout: 3000 });
		const box = await apply.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width);
		await activate(apply);
		const cell = (row: number, column: number) =>
			frame.locator(`td[data-row="${row}"][data-column="${column}"]`);
		await cell(4, 0).waitFor({ state: "hidden" });
		for (const row of [1, 5, 6]) await cell(row, 0).waitFor();
		for (const row of [2, 3, 7]) assert(!(await cell(row, 0).isVisible()));
		assert.match(await cell(5, 0).innerText(), /Review date: 2026-02-30/);
		assert.match(await cell(6, 0).innerText(), /Review date: blank/);
		await activate(cell(1, 2));
		const formula = frame.getByRole("textbox", { name: "Formula bar" });
		await formula.fill("100");
		await Promise.all([
			tabs.waitForSave(
				page,
				(content) =>
					(content as SheetContent).workbook?.sheets[0]?.rows[1]?.[2]?.input ===
					"100",
			),
			formula.press("Enter"),
		]);
		await cell(1, 0).waitFor({ state: "hidden" });
		await page.reload();
		await frame
			.getByRole("button", { name: "Change filter on column A" })
			.waitFor();
		await cell(5, 0).waitFor();
		assert(!(await cell(1, 0).isVisible()));
		const saved = (await tabs.saved()).content.workbook.sheets[0];
		assert.equal(saved.rows[1][2].input, "100");
		await tabs.writeAsAgent({
			kind: "sheet",
			ops: [
				{
					op: "set",
					path: ["workbook", "sheets", { id: saved.id }, "filter"],
					value: {
						...saved.filter,
						conditions: {
							...saved.filter.conditions,
							"0": { kind: "dateBefore", day: "2027-01-01" },
						},
					},
				},
			],
		});
		await cell(2, 0).waitFor();
		assert(!(await cell(3, 0).isVisible()));
		// Clearing what is in view must not clear what the filter hides.
		await range.fill("B3:B5");
		await range.press("Enter");
		assert.equal(await range.inputValue(), "B3");
		await range.fill("B3:B6");
		await range.press("Enter");
		const amounts = (content: SheetContent) =>
			[2, 3, 4, 5].map(
				(row) => content.workbook?.sheets[0]?.rows[row]?.[1]?.input ?? "",
			);
		await Promise.all([
			tabs.waitForSave(
				page,
				(content) => amounts(content as SheetContent)[0] === "",
			),
			page.keyboard.press("Delete"),
		]);
		assert.deepEqual(amounts((await tabs.saved()).content), [
			"",
			"100",
			"100",
			"",
		]);
		console.log(
			`PASS ${width}px: due-day boundary, payment edit, review rows, saved filters and hidden cells`,
		);
	} finally {
		await tabs.stop();
	}
}
