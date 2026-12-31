import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: ["First", "Second"],
		rows: [
			["", ""],
			["", 42],
		],
	},
});
try {
	const { frame, page } = await tabs.open();
	const formula = frame.getByRole("textbox", { name: "Formula bar" });
	const grid = frame.getByRole("grid", { name: "Sheet cells" });
	const addSheet = frame.getByRole("button", { name: "Add sheet" });
	const range = frame.getByRole("textbox", { name: "Cell or range" });
	const press = (key: string) => page.keyboard.press(key);
	const expectFocus = (target: Locator) =>
		target.and(frame.locator(":focus")).waitFor({ timeout: 5_000 });
	const activeCell = (name: string) =>
		grid.getByRole("gridcell", { name, exact: true, selected: true });
	async function expectActiveCell(name: string) {
		await expectFocus(grid);
		const cellId = await activeCell(name).getAttribute("id");
		assert(cellId);
		assert.equal(await grid.getAttribute("aria-activedescendant"), cellId);
	}

	for (const width of [1280, 375]) {
		await page.setViewportSize({ width, height: 800 });
		await range.fill("A1");
		await range.press("Enter");
		await press("ArrowRight");
		await expectActiveCell("B1: blank");
		await press("ArrowDown");
		await expectActiveCell("B2: 42");
		await press("Tab");
		await expectFocus(addSheet);
		await press("Shift+Tab");
		await expectActiveCell("B2: 42");
		await press("Shift+Tab");
		await expectFocus(formula);
	}
	await page.setViewportSize({ width: 1024, height: 800 });
	await range.fill("A1");
	await range.press("Enter");
	await formula.focus();
	await press("Tab");
	await expectFocus(grid);
	await press("1");
	await page.keyboard.type("20");
	await press("Tab");
	await expectFocus(grid);
	assert.equal(await range.inputValue(), "B1");
	await frame
		.getByRole("gridcell", { name: "A1: 120", exact: true })
		.waitFor({ timeout: 5_000 });

	await press("3");
	await press("Shift+Tab");
	await expectFocus(grid);
	assert.equal(await range.inputValue(), "A1");
	await frame
		.getByRole("gridcell", { name: "B1: 3", exact: true })
		.waitFor({ timeout: 5_000 });

	await press("F2");
	await press("Escape");
	await expectFocus(grid);
	await press("Tab");
	await expectFocus(addSheet);
	await press("Shift+Tab");
	await expectFocus(grid);
	await press("Shift+Tab");
	await expectFocus(formula);
	assert.equal(await range.inputValue(), "A1");
	await range.fill("C4");
	await range.press("Enter");
	await expectFocus(grid);
	await press("Meta+a");
	assert.match(await range.inputValue(), /^A1:[A-Z]+[0-9]+$/);
	await press("Escape");
	assert.equal(await range.inputValue(), "C4");
	await press("ArrowRight");
	assert.equal(await range.inputValue(), "D4");
	const b2 = await frame
		.getByRole("gridcell", { name: "B2: 42", exact: true })
		.boundingBox();
	const b5 = await frame
		.getByRole("gridcell", { name: "B5: blank", exact: true })
		.boundingBox();
	assert(b2 && b5);
	await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
	await page.mouse.down();
	await page.mouse.move(b5.x + b5.width / 2, b5.y + b5.height / 2, {
		steps: 3,
	});
	await page.mouse.up();
	assert.equal(await range.inputValue(), "B2:B5");
	await press("Shift+ArrowDown");
	assert.equal(await range.inputValue(), "B2:B6");

	// A change landing repaints the Sheet; the reference being typed stays.
	await range.fill("C4");
	await frame.getByText("Saved", { exact: true }).waitFor({ timeout: 5_000 });
	const { sheets } = (await tabs.saved()).content.workbook;
	await tabs.writeAsAgent({
		kind: "sheet",
		ops: [
			{
				op: "set",
				path: ["workbook", "sheets", { id: sheets[0].id }, "rows", 0, 0],
				value: { input: "7", value: 7 },
			},
		],
	});
	await frame
		.getByRole("gridcell", { name: "A1: 7", exact: true })
		.waitFor({ timeout: 5_000 });
	assert.equal(await range.inputValue(), "C4");
	await range.press("Enter");
	await expectFocus(grid);
	assert.equal(await range.inputValue(), "C4");
	await range.fill("B2");
	await range.press("Enter");
	await tabs.writeAsAgent({
		kind: "sheet",
		ops: [
			{
				op: "set",
				path: ["workbook", "sheets", { id: sheets[0].id }, "rows", 1, 1],
				value: { input: "9", value: 9 },
			},
		],
	});
	await expectActiveCell("B2: 9");
	console.log(
		"PASS Sheet: active cell exposed at 1280px and 375px, focus retained on repaint, Tab exits, and editing navigation still works",
	);
} finally {
	await tabs.stop();
}
