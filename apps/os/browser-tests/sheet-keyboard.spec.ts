import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: ["First", "Second"],
		rows: [["", ""]],
	},
});
try {
	const { frame, page } = await tabs.open();
	await page.setViewportSize({ width: 1024, height: 800 });
	const formula = frame.getByRole("textbox", { name: "Formula bar" });
	const grid = frame.locator(".grid");
	const addSheet = frame.getByRole("button", { name: "Add sheet" });
	const range = frame.getByRole("textbox", { name: "Cell or range" });
	const press = (key: string) => page.keyboard.press(key);
	const expectFocus = (target: Locator) =>
		target.and(frame.locator(":focus")).waitFor({ timeout: 5_000 });

	await formula.focus();
	await press("Tab");
	await expectFocus(grid);
	await press("1");
	await page.keyboard.type("20");
	await press("Tab");
	await expectFocus(grid);
	assert.equal(await range.inputValue(), "B1");
	await frame
		.getByRole("gridcell", { name: "A1", exact: true })
		.getByText("120", { exact: true })
		.waitFor({ timeout: 5_000 });

	await press("3");
	await press("Shift+Tab");
	await expectFocus(grid);
	assert.equal(await range.inputValue(), "A1");
	await frame
		.getByRole("gridcell", { name: "B1", exact: true })
		.getByText("3", { exact: true })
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
	console.log(
		"PASS 1024px Sheet: Tab exits in both directions and still commits and moves between cells while editing",
	);
} finally {
	await tabs.stop();
}
