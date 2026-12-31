import assert from "node:assert/strict";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { startEditorTabs } from "./doc-editor-tabs";

const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const tabs = await startEditorTabs({
	kind: "document",
	content: {
		kind: "document",
		blocks: [],
		richText: {
			type: "doc",
			content: [
				paragraph("The reported total was 200."),
				paragraph("Historical: Total was 200."),
				paragraph("North was 150."),
			],
		},
	},
});
try {
	const createSheet = (title: string, north: number, south: number) => {
		const content = {
			kind: "sheet" as const,
			columns: ["Area", "Count"],
			rows: [
				["Area", "Count"],
				["North", north],
				["South", south],
				["Total", "=SUM(B2:B3)"],
			],
		};
		// The fixture serves stored cell values; the live API evaluates on read.
		return tabs.createOutput("sheet", title, {
			...content,
			workbook: evaluateWorkbook(workbookFromProjection(content)),
		});
	};
	await createSheet("November figures", 120, 80);
	const { output, revision } = await createSheet("December figures", 150, 100);
	const before = await tabs.saved();
	const { page, frame, editor } = await tabs.open();
	const dialog = frame.getByRole("dialog", {
		name: "Check figures against a sheet",
	});
	for (const width of [1440, 375]) {
		await page.setViewportSize({ width, height: 800 });
		await frame.getByRole("button", { name: "More", exact: true }).click();
		await frame
			.getByRole("menuitem", { name: "Check figures against a sheet" })
			.click();
		await dialog
			.getByLabel("Sheet file")
			.selectOption({ label: "December figures" });
		await dialog.getByLabel("Label and number range").fill("A2:B4");
		await dialog.getByRole("button", { name: "Compare figures" }).click();
		const status = dialog.getByRole("status");
		await dialog
			.getByText(/^(Checked:|No comparable|Could not compare)/)
			.waitFor();
		assert.equal(
			await status.textContent(),
			"Checked: 2. Differences to review: 1.",
		);
		await dialog
			.getByText("Report: 200 · Sheet B4: 250", { exact: true })
			.waitFor();
		assert.equal(await dialog.getByRole("listitem").count(), 1);
		assert.equal(
			await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
			true,
		);
		await dialog.getByRole("button", { name: "Show in report" }).click();
		await dialog.waitFor({ state: "hidden" });
		assert.equal(
			await editor.evaluate(() => getSelection()?.toString()),
			"The reported total was 200.",
		);
		console.log(`Report figure comparison passed at ${width}px`);
	}
	assert.deepEqual(await tabs.saved(), before);
	assert.deepEqual(await tabs.saved(output.id), revision);
} finally {
	await tabs.stop();
}
