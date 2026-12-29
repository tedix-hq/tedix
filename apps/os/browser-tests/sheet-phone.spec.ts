import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Locator } from "playwright";
import { SHEET_SERVER_SOURCE } from "@tedix/api-contract/assets/sheet-blueprint";
import { startEditorTabs } from "./doc-editor-tabs";

const tabs = await startEditorTabs({
	kind: "sheet",
	phone: { width: 390, height: 844 },
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: ["Item", "Quantity", "Warehouse"],
		rows: [["Bolts", 12, "East"]],
	},
});
try {
	const { frame, page } = await tabs.open();
	const more = frame.getByRole("button", { name: "More actions" });
	const download = frame.getByRole("button", { name: "Download" });
	const bold = frame.getByRole("button", { name: /^Bold/ });
	const formula = frame.getByRole("textbox", { name: "Formula bar" });
	const assertTarget = async (target: Locator) => {
		const box = await target.boundingBox();
		assert(
			box &&
				box.width >= 44 &&
				box.height >= 44 &&
				box.x >= 0 &&
				box.x + box.width <= 390,
			`${await target.getAttribute("aria-label")}: ${JSON.stringify(box)}`,
		);
	};
	const assertPageFits = async () => {
		for (const context of page.frames()) {
			const { content, viewport } = await context.evaluate(() => ({
				content: document.documentElement.scrollWidth,
				viewport: document.documentElement.clientWidth,
			}));
			assert(content <= viewport, `Page overflow: ${content} > ${viewport}`);
		}
	};
	for (const target of [
		bold,
		frame.getByRole("button", { name: /^Italic/ }),
		frame.getByRole("button", { name: /^Underline/ }),
		more,
		download,
		formula,
	])
		await assertTarget(target);
	await assertPageFits();

	const shareFile = page.getByRole("button", {
		name: "Share this file",
		exact: true,
	});
	await shareFile.waitFor();
	await assertTarget(shareFile);
	await shareFile.tap();
	const shareDialog = page.getByRole("dialog", { name: "Share this file" });
	await shareDialog.locator("[data-share-open-item]").waitFor();
	await shareDialog.getByRole("button", { name: "Close", exact: true }).tap();
	await shareDialog.waitFor({ state: "hidden" });

	assert.equal(
		await frame.getByRole("button", { name: "Strikethrough" }).count(),
		0,
	);
	await more.tap();
	const menu = frame.getByRole("menu", { name: "More actions" });
	await assertTarget(menu.getByRole("menuitem", { name: "Strikethrough" }));
	await assertPageFits();
	await menu.getByRole("menuitem", { name: "Formatting options" }).tap();
	const formatting = frame.getByRole("dialog", { name: "Formatting options" });
	await formatting.getByRole("combobox", { name: "Number format" }).waitFor();
	await formatting.getByRole("button", { name: "Done" }).tap();

	const quantity = frame.locator('td[data-row="0"][data-column="1"]');
	await quantity.tap();
	await formula.tap();
	assert.equal(await formula.inputValue(), "12");
	await formula.fill("37");
	await formula.press("Enter");
	await quantity.getByText("37", { exact: true }).waitFor();
	await quantity.tap();
	await bold.tap();
	assert.equal(await bold.getAttribute("aria-pressed"), "true");

	// The fixture server does not run gadget methods. Run the real Sheet
	// export against the revision saved by this browser before downloading.
	const SheetApp = new Function(
		SHEET_SERVER_SOURCE.replace("export class App", "class App") +
			"\nreturn App;",
	)();
	const sheetApp = new SheetApp(
		{},
		{
			CONFIG: { settings: { slot: "sheet" } },
			TEDIX: {
				outputsRead: async () => ({
					output: { title: "Browser test file" },
					revision: await tabs.saved(),
				}),
			},
		},
	);
	await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
		const { json } = route.request().postDataJSON();
		if (json.method !== "exportCsv") return route.fallback();
		await route.fulfill({
			json: { json: { result: await sheetApp.exportCsv() } },
		});
	});
	await download.tap();
	const csv = frame.getByRole("menuitem", { name: "CSV file" });
	await assertTarget(csv);
	const [file] = await Promise.all([page.waitForEvent("download"), csv.tap()]);
	assert.match(file.suggestedFilename(), /\.csv$/);
	assert.match(await readFile((await file.path())!, "utf8"), /Bolts,37,East/);
	assert.equal(
		(await tabs.saved()).content.workbook.sheets[0].rows[0][1].format.bold,
		true,
	);
	await assertPageFits();

	const panes = page.getByLabel("Workspace pane");
	const files = panes.getByText("Files", { exact: true });
	const sheet = page
		.locator("#workspace-outputs-panel")
		.getByText("Browser test file", { exact: true });
	for (const viaChat of [false, true]) {
		if (viaChat) await panes.getByText("Chat", { exact: true }).tap();
		await files.tap();
		await sheet.tap();
		await quantity
			.getByText("37", { exact: true })
			.waitFor({ state: "visible" });
		await sheet.waitFor({ state: "hidden" });
	}
	console.log(
		"PASS 390 × 844 phone: 44 px controls, secondary menu, touch edit and CSV download without page overflow",
	);
} finally {
	await tabs.stop();
}
