import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

for (const phone of [undefined, { width: 375, height: 844 }]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Quantity", "Double", "Note"],
			rows: [
				[3, null, "Keep this"],
				[4, 8, null],
			],
		},
	});
	try {
		const { page, frame } = await tabs.open();
		const formula = frame.getByRole("textbox", { name: "Formula bar" });
		const quantity = frame.getByRole("gridcell", { name: /^A1:/ });
		const double = frame.getByRole("gridcell", { name: /^B1:/ });
		async function enter(
			cell: typeof quantity,
			input: string,
			value: number,
			column: number,
		) {
			await cell.click();
			await formula.fill(input);
			const saved = tabs.waitForSave(
				page,
				(content) =>
					(content as { rows: unknown[][] }).rows[0]?.[column] === value,
			);
			await formula.press("Enter");
			await saved;
		}
		await enter(double, "=A1*2", 6, 1);
		await enter(quantity, "5", 5, 0);
		await double.getByText("10", { exact: true }).waitFor();
		if (phone) {
			await double.tap();
			await frame.getByRole("button", { name: "More actions" }).tap();
			await frame.getByRole("menuitem", { name: "Cell history" }).tap();
		} else {
			await double.click({ button: "right" });
			await frame.getByRole("menuitem", { name: "Cell history" }).click();
		}
		const history = page.getByRole("dialog", { name: "Cell history for B1" });
		const rows = history.getByRole("listitem");
		await rows
			.first()
			.getByText("Recalculated by formula", { exact: false })
			.waitFor();
		assert.equal(await rows.count(), 2);
		assert.equal(await rows.nth(0).getByText("10", { exact: true }).count(), 1);
		assert.equal(await rows.nth(1).getByText("6", { exact: true }).count(), 1);
		assert.equal(
			await rows
				.nth(0)
				.getByText(/^You ·/)
				.count(),
			1,
		);
		assert(await rows.nth(0).locator("time").getAttribute("datetime"));
		await rows.nth(1).getByRole("button", { name: "View version 2" }).click();
		await page
			.getByRole("dialog", { name: "Version 2" })
			.locator("[data-version-content]")
			.waitFor();
		await page
			.getByRole("button", { name: "Cell history", exact: true })
			.click();
		const restore = history.getByRole("button", {
			name: "Restore value from version 2",
		});
		if (phone) {
			const box = await restore.boundingBox();
			assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= 375);
			await restore.tap();
		} else await restore.click();
		const confirm = page.getByRole("alertdialog", {
			name: "Restore B1 from version 2?",
		});
		await confirm
			.getByText("saved result as a fixed value", { exact: false })
			.waitFor();
		await confirm.getByRole("button", { name: "Restore", exact: true }).click();
		await confirm.waitFor({ state: "hidden" });
		const { content } = await tabs.saved();
		assert.deepEqual(content.rows[0], [5, 6, "Keep this"]);
		assert.equal(content.workbook.sheets[0].rows[0][1].input, "6");
		await history.getByRole("button", { name: "Close", exact: true }).click();
		await double.getByText("6", { exact: true }).waitFor();
		const savedVersion = (await tabs.saved()).revision;
		const sheetId = content.workbook.sheets[0].id;
		const put = (
			row: number,
			column: number,
			input: string,
			value: string | number,
		) => ({
			op: "set",
			path: ["workbook", "sheets", { id: sheetId }, "rows", row, column],
			value: { input, value },
		});
		await tabs.writeAsAgent({
			kind: "sheet",
			ops: [put(0, 1, "27", 27), put(1, 1, "28", 28)],
		});
		await tabs.writeAsAgent({
			kind: "sheet",
			ops: [put(0, 2, "Later note", "Later note")],
		});
		await double.getByText("27", { exact: true }).waitFor();
		const range = frame.getByRole("textbox", { name: "Cell or range" });
		await range.fill("B1:B2");
		await range.press("Enter");
		if (phone) await frame.getByRole("button", { name: "More actions" }).tap();
		else await double.click({ button: "right" });
		const menu = frame.getByRole("menuitem", { name: "Range history" });
		if (phone) await menu.tap();
		else await menu.click();
		const rangeHistory = page.getByRole("dialog", {
			name: "Range history for B1:B2",
		});
		await rangeHistory
			.getByRole("button", {
				name: `Preview version ${savedVersion}`,
				exact: true,
			})
			.click();
		const preview = page.getByRole("dialog", {
			name: `Restore B1:B2 from version ${savedVersion}`,
		});
		const replacements = preview.getByRole("row");
		await replacements.filter({ hasText: "B2" }).waitFor();
		assert.equal(await replacements.count(), 3);
		for (const [address, currentValue, savedValue] of [
			["B1", "27", "6"],
			["B2", "28", "8"],
		]) {
			const row = replacements.filter({
				has: page.getByRole("rowheader", { name: address, exact: true }),
			});
			assert.deepEqual(await row.getByRole("cell").allTextContents(), [
				currentValue,
				savedValue,
			]);
		}
		assert.deepEqual((await tabs.saved()).content.rows, [
			[5, 27, "Later note"],
			[4, 28, null],
		]);
		const restoreRange = preview.getByRole("button", {
			name: "Restore range",
			exact: true,
		});
		if (phone) {
			const box = await restoreRange.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= 375);
			await restoreRange.tap();
		} else await restoreRange.click();
		await preview.waitFor({ state: "hidden" });
		const recovered = await tabs.saved();
		assert.deepEqual(recovered.content.rows, [
			[5, 6, "Later note"],
			[4, 8, null],
		]);
		assert.equal(recovered.revision, savedVersion + 3);
		await double.getByText("6", { exact: true }).waitFor();
		console.log(
			`Cell history and B1:B2 range restore passed at ${phone?.width ?? 1280} px. Preview 27 → 6 and 28 → 8. Later note preserved in version ${recovered.revision}.`,
		);
	} finally {
		await tabs.stop();
	}
}
