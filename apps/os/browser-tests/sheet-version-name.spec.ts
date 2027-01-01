import assert from "node:assert/strict";
import { join } from "node:path";
import type { Locator } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

const months = [
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];
const baseline = [110, 120, 130, 140, 150, 160, 170, 180];
const replanned = [210, 220, 230, 240, 250, 260, 270, 280];
const name = "Budget before May replan";

for (const width of [1280, 375]) {
	const phone = width === 375;
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: phone ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Month", "Budget"],
			rows: months.map((month, index) => [month, baseline[index]]),
		},
	});
	try {
		const { page, frame } = await tabs.open();
		const activate = (target: Locator) =>
			phone ? target.tap() : target.click();
		const historyButton = page.getByRole("button", {
			name: "Version history",
			exact: true,
		});
		const history = page.getByRole("dialog", { name: "Version history" });
		const original = await tabs.saved();
		await activate(historyButton);
		await activate(history.getByRole("button", { name: "View version 1" }));
		const version = page.getByRole("dialog", {
			name: "Version 1",
			exact: true,
		});
		await activate(
			version.getByRole("button", { name: "Name version", exact: true }),
		);
		await version.getByRole("textbox", { name: "Version name" }).fill(name);
		await activate(version.getByRole("button", { name: "Save name" }));
		const named = page.getByRole("dialog", { name, exact: true });
		await named.waitFor();
		await named.getByRole("button", { name: "Close", exact: true }).click();
		const afterNaming = await tabs.saved();
		assert.equal(afterNaming.id, original.id);
		assert.deepEqual(afterNaming.content, original.content);

		// Paste the changed May through December figures into the live editor.
		const may = frame.getByRole("gridcell", { name: /^B1:/ });
		await activate(may);
		const saved = tabs.waitForSave(
			page,
			(content) =>
				(content as { rows: unknown[][] }).rows.at(-1)?.[1] ===
				replanned.at(-1),
		);
		await may.evaluate((cell, values) => {
			const clipboardData = new DataTransfer();
			clipboardData.setData("text/plain", values);
			cell.dispatchEvent(
				new ClipboardEvent("paste", { bubbles: true, clipboardData }),
			);
		}, replanned.join("\n"));
		await saved;
		const revised = await tabs.saved();
		assert.equal(revised.revision, original.revision + 1);
		assert.deepEqual(
			revised.content.rows.map((row: unknown[]) => row[1]),
			replanned,
		);

		// A fresh editor tab has no cached history or selection from the first tab.
		const reopened = (await tabs.open()).page;
		await activate(
			reopened.getByRole("button", { name: "Version history", exact: true }),
		);
		const reopenedHistory = reopened.getByRole("dialog", {
			name: "Version history",
		});
		await reopenedHistory
			.getByRole("button", { name: `View ${name}`, exact: true })
			.waitFor();
		await activate(
			reopenedHistory.getByRole("button", {
				name: "Named versions",
				exact: true,
			}),
		);
		await activate(
			reopenedHistory.getByRole("button", {
				name: `View ${name}`,
				exact: true,
			}),
		);
		const preview = reopened.getByRole("dialog", { name, exact: true });
		const content = preview.locator("[data-version-content]");
		for (const number of baseline)
			await content.getByText(String(number), { exact: true }).waitFor();
		const box = await preview.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width);
		const evidenceDir = process.env.TEDIX_SHEET_VERSION_EVIDENCE_DIR;
		if (evidenceDir)
			await reopened.screenshot({
				path: join(evidenceDir, `sheet-version-${width}.png`),
			});
		assert.deepEqual(await tabs.saved(), revised);
		console.log(
			`Named baseline opened with all 8 original values at ${width} px. All 8 revised values still saved.`,
		);
	} finally {
		await tabs.stop();
	}
}
