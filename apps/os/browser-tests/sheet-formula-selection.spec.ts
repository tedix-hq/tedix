import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { sheetContent } from "../dev/local-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

for (const phone of [undefined, { width: 375, height: 844 }]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: sheetContent,
	});
	try {
		const { frame, page } = await tabs.open();
		const activate = (target: Locator) =>
			phone ? target.tap() : target.click();
		const cell = (address: "A1" | "B1") =>
			frame.getByRole("gridcell", { name: new RegExp(`^${address}:`) });
		const formula = frame.getByRole("textbox", { name: "Formula bar" });
		const range = frame.getByRole("textbox", { name: "Cell or range" });

		await activate(cell("B1"));
		assert.equal(await formula.inputValue(), "371500");
		await formula.fill("371501");
		await activate(cell("A1"));
		assert.equal(await range.inputValue(), "A1");
		assert.equal(await formula.inputValue(), "W29");
		await frame.getByText("Saved", { exact: true }).waitFor();
		const saved = await tabs.saved();
		assert.deepEqual(
			saved.content.workbook.sheets[0].rows[0]
				.slice(0, 2)
				.map((entry: { input: string }) => entry.input),
			["W29", "371501"],
		);

		await activate(cell("B1"));
		await formula.fill("371502");
		await formula.press("Escape");
		assert.equal(await formula.inputValue(), "371501");
		await activate(cell("A1"));
		await page.close();

		const reopened = await tabs.open();
		const reopenedFormula = reopened.frame.getByRole("textbox", {
			name: "Formula bar",
		});
		for (const [address, value] of [
			["A1", "W29"],
			["B1", "371501"],
		]) {
			await activate(
				reopened.frame.getByRole("gridcell", {
					name: new RegExp(`^${address}:`),
				}),
			);
			assert.equal(await reopenedFormula.inputValue(), value);
		}
		console.log(
			`PASS Weekly Revenue Summary, ${reopened.page.viewportSize()!.width}px ${phone ? "touch" : "mouse"}: B1 saves on selecting A1, Escape cancels, and reopen retains both cells`,
		);
	} finally {
		await tabs.stop();
	}
}
