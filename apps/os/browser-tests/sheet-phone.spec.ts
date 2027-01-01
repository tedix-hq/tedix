import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Locator } from "playwright";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { startEditorTabs } from "./doc-editor-tabs";

const tabs = await startEditorTabs({
	kind: "sheet",
	phone: { width: 375, height: 844 },
	ready: "#formula:enabled",
	content: {
		kind: "sheet",
		columns: ["Item", "Quantity", "Warehouse"],
		rows: [
			["Bolts", 12, "East"],
			...Array.from({ length: 44 }, (_, i) => ["Nuts", i + 1, "West"]),
		],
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
				box.x + box.width <= 375,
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
	const boldBox = await bold.boundingBox();
	const moreBox = await more.boundingBox();
	const downloadBox = await download.boundingBox();
	assert(boldBox && moreBox && downloadBox);
	assert.equal(moreBox.y, boldBox.y, "More actions stays on the toolbar row");
	assert.equal(downloadBox.y, boldBox.y, "Download stays on the toolbar row");
	await assertPageFits();

	const shareFile = page.getByRole("button", {
		name: "Share this file",
		exact: true,
	});
	await shareFile.waitFor();
	await assertTarget(shareFile);
	await shareFile.tap();
	const shareDialog = page.getByRole("dialog", { name: "Share this file" });
	await shareDialog.getByText(/Sharing includes every sheet tab/).waitFor();
	await shareDialog.getByRole("button", { name: "Close", exact: true }).tap();
	await shareDialog.waitFor({ state: "hidden" });

	assert.equal(
		await frame.getByRole("button", { name: "Strikethrough" }).count(),
		0,
	);
	await more.tap();
	const menu = frame.getByRole("menu", { name: "More actions" });
	const createFilter = menu.getByRole("menuitem", {
		name: "Create a shared filter",
	});
	await assertTarget(createFilter);
	assert.equal(
		await menu.getByRole("menuitem", { name: "Filter", exact: true }).count(),
		0,
	);
	await createFilter.tap();
	await frame.getByRole("button", { name: "Filter column A" }).waitFor();
	await more.tap();
	await menu.getByRole("menuitem", { name: "Remove shared filter" }).tap();
	await frame
		.getByRole("button", { name: "Filter column A" })
		.waitFor({ state: "hidden" });
	await more.tap();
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

	const range = frame.getByRole("textbox", { name: "Cell or range" });
	await frame.getByRole("gridcell", { name: /^B2:/ }).tap();
	assert.equal(await range.inputValue(), "B2");
	const startHandle = frame.locator('.selection-handle[data-corner="start"]');
	const endHandle = frame.locator('.selection-handle[data-corner="end"]');
	await assertTarget(startHandle);
	await assertTarget(endHandle);
	const touch = await page.context().newCDPSession(page);
	const swipe = async (target: Locator, dy: number) => {
		const box = await target.boundingBox();
		assert(box);
		const x = Math.round(box.x + box.width / 2);
		const y = Math.round(box.y + box.height / 2);
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [{ x, y }],
		});
		for (let step = 1; step <= 6; step++) {
			await touch.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x, y: y + Math.round((dy * step) / 6) }],
			});
		}
		await touch.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
	};
	const b2 = await frame.getByRole("gridcell", { name: /^B2:/ }).boundingBox();
	const b5 = await frame.getByRole("gridcell", { name: /^B5:/ }).boundingBox();
	assert(b2 && b5);
	await swipe(endHandle, b5.y - b2.y);
	assert.equal(await range.inputValue(), "B2:B5");
	await bold.tap();
	const grid = frame.locator(".grid");
	assert.equal(await grid.evaluate((el) => el.scrollTop), 0);
	await swipe(frame.getByRole("gridcell", { name: /^C12:/ }), -180);
	assert((await grid.evaluate((el) => el.scrollTop)) > 0);
	assert.equal(await range.inputValue(), "B2:B5");
	await touch.detach();

	await download.tap();
	const csv = frame.getByRole("menuitem", { name: "CSV file" });
	await assertTarget(csv);
	await csv.tap();
	const visible = frame
		.getByRole("dialog", { name: "Download CSV" })
		.getByRole("button", { name: "Visible rows (45)", exact: true });
	await assertTarget(visible);
	const [file] = await Promise.all([
		page.waitForEvent("download"),
		visible.tap(),
	]);
	assert.match(file.suggestedFilename(), /\.csv$/);
	assert.match(
		await readFile((await file.path())!, "utf8"),
		/^Item,Quantity,Warehouse\r\nBolts,37,East\r\n/,
	);
	// Only now: the swipe's glide outlives a reset, until a tap stops it.
	await grid.evaluate((el) => {
		el.scrollTop = 0;
	});
	assert.equal(
		(await tabs.saved()).content.workbook.sheets[0].rows[0][1].format.bold,
		true,
	);
	const savedRows = (await tabs.saved()).content.workbook.sheets[0].rows;
	for (const row of savedRows.slice(1, 5)) {
		assert.equal(row[1].format.bold, true);
		assert.equal(row[2].format?.bold, undefined);
	}
	assert.equal(savedRows[5][1].format?.bold, undefined);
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

	const originalColumns = (await tabs.saved()).content.workbook.sheets[0]
		.columns;
	await range.tap();
	await range.fill("A1:B1");
	await range.press("Enter");
	const jumpToCommand = async (group: string, name: string) => {
		await more.tap();
		const jump = menu
			.getByRole("group", { name: "Jump to group" })
			.getByRole("menuitem", { name: group, exact: true });
		await assertTarget(jump);
		await jump.tap();
		const command = menu
			.getByRole("group", { name: group, exact: true })
			.getByRole("menuitem", { name, exact: true });
		const list = await menu.locator(".menu-commands").boundingBox();
		const box = await command.boundingBox();
		assert(
			list &&
				box &&
				box.y >= list.y &&
				box.y + box.height <= list.y + list.height,
			`${name} should be visible before Playwright scrolls to tap it`,
		);
		await command.tap();
	};
	await jumpToCommand("Rows and columns", "Column width");
	await frame.getByRole("textbox", { name: /^Column width/ }).fill("76");
	const resized = tabs.waitForSave(page, () => true);
	await frame.getByRole("button", { name: "Apply", exact: true }).tap();
	await resized;
	assert.deepEqual(
		(await tabs.saved()).content.workbook.sheets[0].columns
			.slice(0, 3)
			.map((column: { width: number }) => column.width),
		[76, 76, originalColumns[2].width],
	);
	await jumpToCommand("History and sources", "Range history");
	const history = page.getByRole("dialog", { name: "Range history for A1:B1" });
	await history.getByRole("button", { name: "Close", exact: true }).tap();
	await jumpToCommand("Data", "Gather monthly sheets…");
	await frame.getByRole("dialog", { name: "Gather monthly sheets" }).waitFor();
	console.log(
		"PASS 375 × 844 phone: touch group jumps to width, range history and monthly sheets, range formatting and resizing, sheet scrolling, touch edit and CSV download",
	);
} finally {
	await tabs.stop();
}

const columns = ["A", "B", "C", "D"];
const fields = ["Name", "Region", "Account", "Notes"];
const customers = Array.from({ length: 300 }, (_, index) => [
	`Customer ${index + 1}`,
	index % 2 === 0 ? "East" : "West",
	index + 1,
	"Hidden column",
]);
const content = {
	kind: "sheet" as const,
	columns,
	rows: [fields, ...customers],
};
const workbook = workbookFromProjection(content);
const sheet = workbook.sheets[0]!;
// Model an imported range, including a legacy column with no gridLabel flag.
sheet.columns = sheet.columns.map(({ id, label, width }) => ({
	id,
	label,
	width,
}));
sheet.hiddenColumns = [3];
sheet.filter = {
	row: 0,
	endRow: 300,
	columns: [0, 1, 2, 3],
	criteria: { "1": ["s:East"] },
	rowOrder: [],
	sort: null,
};
for (const phone of [undefined, { width: 375, height: 844 }]) {
	const sample = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: { ...content, workbook },
	});
	try {
		const { frame, page } = await sample.open();
		const activate = (target: Locator) =>
			phone ? target.tap() : target.click();
		const download = frame.getByRole("button", {
			name: "Download",
			exact: true,
		});
		const dialog = frame.getByRole("dialog", { name: "Download CSV" });
		const openCsv = async () => {
			await activate(download);
			await activate(frame.getByRole("menuitem", { name: "CSV file" }));
			await dialog.waitFor();
		};
		const readCsv = async (name: string) => {
			const target = dialog.getByRole("button", { name, exact: true });
			const box = await target.boundingBox();
			assert(box && box.height >= 44 && box.x >= 0);
			assert(box.x + box.width <= page.viewportSize()!.width);
			const [file] = await Promise.all([
				page.waitForEvent("download"),
				activate(target),
			]);
			return readFile((await file.path())!, "utf8");
		};
		const expectedCsv = (rows: typeof customers) =>
			[fields, ...rows].map((row) => row.slice(0, 3).join(",")).join("\r\n") +
			"\r\n";
		await openCsv();
		await dialog.getByText("Uses the first row as CSV headers.").waitFor();
		await activate(dialog.getByRole("button", { name: "Cancel" }));
		await dialog.waitFor({ state: "hidden" });
		await openCsv();
		assert.equal(
			await readCsv("Visible rows (150)"),
			expectedCsv(customers.filter((row) => row[1] === "East")),
		);
		await openCsv();
		assert.equal(await readCsv("All rows (300)"), expectedCsv(customers));
		await activate(frame.getByRole("button", { name: "More actions" }));
		await activate(
			frame.getByRole("menuitem", { name: "Remove shared filter" }),
		);
		await openCsv();
		assert.equal(await readCsv("Visible rows (300)"), expectedCsv(customers));
		console.log(
			`PASS ${page.viewportSize()!.width}px: CSV row counts, field headers, and files for visible and all rows`,
		);
	} finally {
		await sample.stop();
	}
}
