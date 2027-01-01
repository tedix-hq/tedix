import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { FrameLocator, Locator, Page } from "playwright";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const people = ["Ana", "Ben", "Ana", "Ben", "Cleo", "Ana", "Ben", "Cleo"];

const grid = [
	["Person", "Shift"],
	...people.map((name, index) => [name, index % 2 ? "Late" : "Early"]),
];

for (const width of [1280, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: phone ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["A", "B"],
			rows: grid,
			workbook: {
				activeSheetId: "sheet-1",
				sheets: [
					{
						id: "sheet-1",
						name: "Sheet1",
						columns: ["A", "B"].map((label, index) => ({
							id: `column-${index + 1}`,
							label,
							gridLabel: true,
							width: 120,
						})),
						rows: grid.map((row) =>
							row.map((value) => ({ input: value, value })),
						),
						frozenRows: 0,
						frozenColumns: 0,
					},
				],
			},
		},
	});
	try {
		const activate = (target: Locator) =>
			phone ? target.tap() : target.click();
		const cell = (frame: FrameLocator, row: number) =>
			frame.locator(`td[data-row="${row}"][data-column="0"]`);
		const shown = async (frame: FrameLocator) => {
			const rows: string[] = [];
			for (let row = 1; row <= people.length; row++)
				if (await cell(frame, row).isVisible())
					rows.push(await cell(frame, row).innerText());
			return rows;
		};
		const fits = async (page: Page) => {
			for (const context of page.frames()) {
				const sizes = await context.evaluate(() => ({
					content: document.documentElement.scrollWidth,
					viewport: document.documentElement.clientWidth,
				}));
				assert(sizes.content <= sizes.viewport, JSON.stringify(sizes));
			}
		};
		const ana = await tabs.open();
		const ben = await tabs.open();
		for (const window of [ana, ben]) await cell(window.frame, 1).waitFor();

		// Ana narrows the rows to her own; Ben's window is untouched.
		await activate(ana.frame.getByRole("button", { name: "More actions" }));
		await activate(
			ana.frame.getByRole("menuitem", { name: "Filter rows just for me…" }),
		);
		const box = ana.frame.getByRole("searchbox", {
			name: "Filter rows just for me",
		});
		await box.fill("ana");
		await cell(ana.frame, 2).waitFor({ state: "hidden" });
		assert.deepEqual(await shown(ana.frame), ["Ana", "Ana", "Ana"]);
		assert.deepEqual(await shown(ben.frame), people);
		const mine = ana.frame.getByRole("button", { name: /^My filter/ });
		assert.match(await mine.innerText(), /^My filter: 3 of 8 rows · Clear$/);
		assert.equal(await ben.frame.locator("#my-filter-state").isHidden(), true);
		assert.equal(await ben.frame.locator("#filter-state").isHidden(), true);
		assert.equal(
			(await tabs.saved()).content.workbook?.sheets[0]?.filter,
			undefined,
		);
		await activate(ana.frame.getByRole("button", { name: "Done" }));

		// A shared filter reaches both windows, and is named as shared.
		const saved = (await tabs.saved()).content.workbook.sheets[0];
		await tabs.writeAsAgent({
			kind: "sheet",
			ops: [
				{
					op: "set",
					path: ["workbook", "sheets", { id: saved.id }, "filter"],
					value: {
						row: 0,
						endRow: 8,
						columns: [],
						criteria: { "0": ["s:Ana", "s:Ben"] },
					},
				},
			],
		});
		const everyone = (frame: FrameLocator) =>
			frame.getByRole("button", { name: /^Shared filter/ });
		await everyone(ben.frame).waitFor();
		assert.match(
			await everyone(ben.frame).innerText(),
			/^Shared filter: 6 of 8 rows · Show all$/,
		);
		assert.deepEqual(await shown(ben.frame), [
			"Ana",
			"Ben",
			"Ana",
			"Ben",
			"Ana",
			"Ben",
		]);
		assert.deepEqual(await shown(ana.frame), ["Ana", "Ana", "Ana"]);
		await everyone(ana.frame).waitFor();
		await mine.waitFor();
		assert.match(await mine.innerText(), /^My filter: 3 of 6 rows · Clear$/);
		assert.equal(await ben.frame.locator("#my-filter-state").isHidden(), true);
		await fits(ana.page);

		// CSV says which filters it leaves out, and leaves out both.
		await activate(ana.frame.getByRole("button", { name: "Download" }));
		await activate(ana.frame.getByRole("menuitem", { name: /^CSV file/ }));
		const dialog = ana.frame.getByRole("dialog", { name: "Download CSV" });
		await dialog.waitFor();
		assert.match(
			await dialog.innerText(),
			/Leaves out rows hidden by the shared filter and by your own filter\./,
		);
		const [file] = await Promise.all([
			ana.page.waitForEvent("download"),
			activate(dialog.getByRole("button", { name: "Visible rows (3)" })),
		]);
		assert.equal(
			await readFile((await file.path())!, "utf8"),
			"Person,Shift\r\nAna,Early\r\nAna,Early\r\nAna,Late\r\n".replace(
				"Ana,Early\r\nAna,Late",
				"Ana,Early\r\nAna,Late",
			),
		);

		// Excel and PDF come from the saved file, so the menu says so.
		await activate(ana.frame.getByRole("button", { name: "Download" }));
		await ana.frame
			.getByRole("menuitem", {
				name: "Excel file · shared filter",
			})
			.waitFor();
		await ana.page.keyboard.press("Escape");

		// Clearing only changes Ana's window.
		await activate(mine);
		await mine.waitFor({ state: "hidden" });
		assert.deepEqual(await shown(ana.frame), await shown(ben.frame));
		await fits(ana.page);
		console.log(`PASS ${width}px: own filter, shared filter, CSV and exports`);
	} finally {
		await tabs.stop();
	}
}
