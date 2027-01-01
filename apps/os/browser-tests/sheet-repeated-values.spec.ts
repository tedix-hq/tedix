import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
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
			columns: ["Name", "Date"],
			rows: [
				["Sam*", "2027-01-02"],
				["sam*", "2027-01-02"],
				["Sam*", "2027-01-03"],
				["Sam", "2027-01-02"],
				["Sam*", null],
				["Sam*", null],
				[null, "2027-01-02"],
				[null, "2027-01-02"],
			],
		},
	});
	try {
		const { frame, page } = await tabs.open();
		const activate = (locator: Locator) =>
			width === 375 ? locator.tap() : locator.click();
		const more = frame.getByRole("button", { name: "More actions" });
		await activate(more);
		await activate(
			frame.getByRole("menuitem", { name: /Color cells by value/ }),
		);
		const dialog = frame.getByRole("dialog", { name: "Color cells by value" });
		await dialog.getByLabel("Cells", { exact: true }).fill("A1:A8");
		await dialog.getByLabel("When the value").selectOption("repeated");
		const save = async (button: string, compareColumn?: number) => {
			await Promise.all([
				tabs.waitForSave(
					page,
					(content) =>
						(content as SheetContent).workbook?.sheets[0]?.colorRules?.some(
							(rule) =>
								rule.when === "repeated" &&
								rule.compareColumn === compareColumn,
						) ?? false,
				),
				activate(dialog.getByRole("button", { name: button, exact: true })),
			]);
		};
		const paintedRows = () =>
			frame
				.locator('td[data-column="0"]')
				.evaluateAll((cells) =>
					cells
						.filter(
							(cell) =>
								(cell as HTMLElement).style.backgroundColor ===
								"rgb(255, 199, 206)",
						)
						.map((cell) => Number((cell as HTMLElement).dataset.row)),
				);
		await save("Add rule");
		assert.deepEqual(await paintedRows(), [0, 1, 2, 4, 5]);
		await activate(
			dialog.getByRole("button", { name: "A1:A8 is repeated", exact: true }),
		);
		const pair = dialog.getByLabel("Match column (optional)");
		const box = await pair.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width);
		await pair.fill("B");
		await save("Save rule", 1);
		assert.deepEqual(await paintedRows(), [0, 1]);
		await activate(dialog.getByRole("button", { name: "Done" }));

		await activate(frame.getByRole("button", { name: "Download" }));
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			activate(
				frame.getByRole("menuitem", { name: "Excel file", exact: true }),
			),
		]);
		assert.match(download.suggestedFilename(), /\.xlsx$/);
		const file = await readOfficeFile(
			await readFile((await download.path())!),
			"xlsx",
		);
		assert.equal(file.kind, "sheet");
		assert.deepEqual(file.sheets[0]?.colorRules, [
			{
				range: "A2:A9",
				when: "repeated",
				compareColumn: 1,
				textColor: "#9c0006",
				fillColor: "#ffc7ce",
			},
		]);

		// A newly matching row also changes the color of rows the user did not edit.
		await activate(frame.locator('td[data-row="1"][data-column="1"]'));
		const formula = frame.getByRole("textbox", { name: "Formula bar" });
		await formula.fill("2027-01-03");
		await Promise.all([
			tabs.waitForSave(
				page,
				(content) =>
					(content as SheetContent).workbook?.sheets[0]?.rows[1]?.[1]?.input ===
					"2027-01-03",
			),
			formula.press("Enter"),
		]);
		assert.deepEqual(await paintedRows(), [1, 2]);
		console.log(
			`Repeated values, matching date, live recoloring and Excel download at ${width} px`,
		);
	} finally {
		await tabs.stop();
	}
}
