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
			columns: ["A", "B"],
			rows: [
				["Due date", "Invoice"],
				["2026-12-31", "December"],
				["2027-01-01", "First of January"],
				["2027-01-31", "Last of January"],
				["2027-02-01", "February"],
				[null, "Missing"],
				["2027-02-30", "Mistyped"],
			],
		},
	});
	try {
		const { frame, page } = await tabs.open();
		const activate = (target: Locator) =>
			width === 375 ? target.tap() : target.click();
		const selection = frame.getByRole("textbox", { name: "Cell or range" });
		await selection.fill("A1:B7");
		await selection.press("Enter");
		await activate(frame.getByRole("button", { name: "More actions" }));
		await activate(
			frame.getByRole("menuitem", { name: "Create a shared filter" }),
		);
		await activate(frame.getByRole("button", { name: "Filter column A" }));
		const change = frame.getByRole("button", {
			name: "Change filter on column A",
		});
		const mode = frame.getByLabel("Filter by", { exact: true });
		const month = frame.getByLabel("Month", { exact: true });
		const year = frame.getByLabel("Year", { exact: true });
		const start = frame.getByLabel("Start date", { exact: true });
		const end = frame.getByLabel("End date", { exact: true });
		const apply = frame.getByRole("button", { name: "Apply", exact: true });
		const dialog = frame.getByRole("dialog", { name: /^Column A:/ });
		const cell = (row: number) =>
			frame.locator(`td[data-row="${row}"][data-column="0"]`);
		const expectRows = async (shown: number[], hidden: number[]) => {
			for (const row of shown) await cell(row).waitFor();
			for (const row of hidden) await cell(row).waitFor({ state: "hidden" });
			assert.match(await cell(5).innerText(), /Review date: blank/);
			assert.match(await cell(6).innerText(), /Review date: 2027-02-30/);
		};
		const save = (kind: "dateMonth" | "dateRange") =>
			Promise.all([
				tabs.waitForSave(
					page,
					(content) =>
						(content as SheetContent).workbook?.sheets[0]?.filter?.conditions?.[
							"0"
						]?.kind === kind,
				),
				activate(apply),
			]);
		const checkDialog = async () => {
			const box = await dialog.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			assert(
				await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
			);
		};
		const proof = process.env.TEDIX_DATE_FILTER_PROOF_DIR;

		await mode.selectOption("dateMonth");
		await month.selectOption("01");
		await year.fill("2027");
		await checkDialog();
		await save("dateMonth");
		await page.reload();
		await expectRows([2, 3, 5, 6], [1, 4]);
		if (proof)
			await page.screenshot({ path: `${proof}/month-result-${width}.png` });
		await activate(change);
		assert.equal(await mode.inputValue(), "dateMonth");
		assert.equal(await month.inputValue(), "01");
		assert.equal(await year.inputValue(), "2027");
		if (proof)
			await dialog.screenshot({ path: `${proof}/month-controls-${width}.png` });

		await mode.selectOption("dateRange");
		await start.fill("2026-12-31");
		await end.fill("2027-01-01");
		await checkDialog();
		await save("dateRange");
		await page.reload();
		await expectRows([1, 2, 5, 6], [3, 4]);
		await activate(change);
		assert.equal(await mode.inputValue(), "dateRange");
		assert.equal(await start.inputValue(), "2026-12-31");
		assert.equal(await end.inputValue(), "2027-01-01");
		if (proof)
			await dialog.screenshot({ path: `${proof}/range-controls-${width}.png` });
		console.log(
			`PASS ${width}px: inclusive month and range, review rows, and saved controls after reload`,
		);
	} finally {
		await tabs.stop();
	}
}
