import assert from "node:assert/strict";
import type { Page } from "playwright";
import { installFixtureEditor, startEditorTabs } from "./doc-editor-tabs";

const summary = {
	kind: "document",
	blocks: [],
	richText: {
		type: "doc",
		content: [
			{
				type: "paragraph",
				content: [{ type: "text", text: "Responses were 60." }],
			},
		],
	},
};
const tabs = await startEditorTabs({ kind: "document", content: summary });
const evidence = process.env.TEDIX_BROWSER_EVIDENCE_DIR;
const patch = "/api/rpc/osWorkspaces/outputs/patch";
const saving = (page: Page, outputId: string) =>
	page.waitForResponse(
		(response) =>
			response.url().endsWith(patch) &&
			response.ok() &&
			response.request().postDataJSON().json.outputId === outputId,
	);

try {
	for (const width of [1440, 375]) {
		const height = width === 375 ? 812 : 900;
		const viewport = (page: Page) => page.setViewportSize({ width, height });
		const reportId =
			width === 1440
				? tabs.outputId
				: (await tabs.createOutput("document", "Phone survey summary", summary))
						.output.id;
		if (width === 375)
			await installFixtureEditor(
				tabs.rpc,
				tabs.workspaceId,
				reportId,
				"document",
			);
		const sheetTitle = `Fictional survey ${width}`;
		const { output } = await tabs.createOutput("sheet", sheetTitle, {
			kind: "sheet",
			columns: ["Group", "Answer"],
			rows: [
				["Group", "Answer"],
				...Array.from({ length: 60 }, () => ["Responses", "Yes"]),
			],
		});
		await installFixtureEditor(tabs.rpc, tabs.workspaceId, output.id, "sheet");
		const sheet = await tabs.open(viewport, {
			id: output.id,
			ready: "#formula:enabled",
		});
		const range = sheet.frame.getByRole("textbox", { name: "Cell or range" });
		async function selectRange(address: string) {
			await range.fill(address);
			await range.press("Enter");
		}
		await selectRange("A1:B61");
		await sheet.frame.getByRole("button", { name: "More actions" }).click();
		await sheet.frame
			.getByRole("menuitem", { name: "Add pivot table" })
			.click();
		const creation = sheet.frame.getByRole("dialog", {
			name: "Create pivot table",
		});
		await creation
			.getByLabel("Group rows by")
			.selectOption({ label: "Group · A" });
		await creation
			.getByLabel("Values to summarize")
			.selectOption({ label: "Answer · B" });
		await creation.getByLabel("Summarize by").selectOption("count");
		const created = saving(sheet.page, output.id);
		await creation.getByRole("button", { name: "Create pivot" }).click();
		await created;
		await sheet.frame.getByText("Saved", { exact: true }).waitFor();
		const initial = await tabs.saved(output.id);
		const pivot = initial.content.workbook.sheets[1];
		assert.equal(pivot.rows[0][1].value, 60);
		const notice = sheet.frame.locator("#pivot-range-notice");
		await notice.getByText("Pivot source: Sheet1 · A1:B61").waitFor();
		if (evidence)
			await sheet.page.screenshot({
				path: `${evidence}/pivot-before-${width}.png`,
			});

		const doc = await tabs.open(viewport, { id: reportId, ready: ".tiptap" });
		await doc.frame.getByRole("button", { name: "More", exact: true }).click();
		await doc.frame
			.getByRole("menuitem", { name: "Check figures against a sheet" })
			.click();
		const check = doc.frame.getByRole("dialog", {
			name: "Check figures against a sheet",
		});
		await check.getByLabel("Sheet file").selectOption({ label: sheetTitle });
		await check.getByLabel("Sheet tab").selectOption({ label: "Pivot" });
		await check.getByLabel("Label and number range").fill("A1:B1");
		const checked = saving(doc.page, reportId);
		await check.getByRole("button", { name: "Compare figures" }).click();
		await check.getByText("Matches source").waitFor();
		await checked;
		const cited = doc.page.context().waitForEvent("page");
		await check
			.getByRole("button", { name: `${sheetTitle} · Pivot!B1` })
			.click();
		const original = await cited;
		const citedValue = original.locator('td[aria-current="true"]');
		await citedValue.getByText("60", { exact: true }).waitFor();
		const citedUrl = original.url();
		assert.equal(
			new URL(citedUrl).searchParams.get("sourceVersion"),
			String(initial.revision),
		);
		await original.close();
		await check.getByRole("button", { name: "Close" }).click();
		const review = doc.frame.locator(".doc-figure-notice");
		assert.equal(await review.isVisible(), false);
		await check.waitFor({ state: "hidden" });

		await sheet.frame.getByRole("tab", { name: "Sheet1" }).click();
		await selectRange("A62");
		const appended = saving(sheet.page, output.id);
		await sheet.frame.getByRole("grid").evaluate((grid) => {
			const clipboard = new DataTransfer();
			clipboard.setData(
				"text/plain",
				Array(5).fill("Responses\tYes").join("\n"),
			);
			grid.dispatchEvent(
				new ClipboardEvent("paste", {
					clipboardData: clipboard,
					bubbles: true,
					cancelable: true,
				}),
			);
		});
		await appended;
		await sheet.frame.getByRole("tab", { name: "Pivot", exact: true }).click();
		await notice
			.getByText("Sheet1 · A1:B61 · Rows outside the pivot range (5): 62–66.")
			.waitFor();
		await sheet.frame
			.getByRole("gridcell", { name: /^B1:/ })
			.getByText("60", { exact: true })
			.waitFor();
		await sheet.frame.getByText("Saved", { exact: true }).waitFor();
		await review.getByText(/Needs review: some rows are outside/).waitFor();
		if (evidence)
			await sheet.page.screenshot({
				path: `${evidence}/pivot-omitted-${width}.png`,
			});

		const extended = saving(sheet.page, output.id);
		await notice
			.getByRole("button", { name: "Extend range to A1:B66" })
			.click();
		await extended;
		await notice.getByText("Pivot source: Sheet1 · A1:B66").waitFor();
		await sheet.frame
			.getByRole("gridcell", { name: /^B1:/ })
			.getByText("65", { exact: true })
			.waitFor();
		await sheet.frame.getByText("Saved", { exact: true }).waitFor();
		const after = await tabs.saved(output.id);
		assert.deepEqual(
			after.content.workbook.sheets.map(({ id }: { id: string }) => id),
			initial.content.workbook.sheets.map(({ id }: { id: string }) => id),
		);
		assert.deepEqual(after.content.workbook.sheets[1].pivot, {
			...pivot.pivot,
			sourceRange: "A1:B66",
		});
		if (evidence)
			await sheet.page.screenshot({
				path: `${evidence}/pivot-extended-${width}.png`,
			});
		await review
			.getByText(/Needs review: the pivot’s workbook changed/)
			.waitFor();
		if (evidence)
			await doc.page.screenshot({
				path: `${evidence}/summary-review-${width}.png`,
			});
		await review.getByRole("button", { name: "Recheck figures" }).click();
		await check.getByText("Report: 60 · Sheet: 65").waitFor();
		await check.getByText("Differs from source").waitFor();
		assert.equal(
			(await tabs.saved(reportId)).content.figureSource.revisionId,
			initial.id,
		);
		await check.getByRole("button", { name: "Close" }).click();

		const repaired = saving(doc.page, reportId);
		await doc.editor.fill("Responses were 65.");
		await repaired;
		const rechecked = saving(doc.page, reportId);
		await review.getByRole("button", { name: "Recheck figures" }).click();
		await check.getByText("Matches source").waitFor();
		await rechecked;
		await check.getByRole("button", { name: "Close" }).click();
		await review.waitFor({ state: "hidden" });
		assert.equal(
			(await tabs.saved(reportId)).content.figureSource.revisionId,
			after.id,
		);

		const old = await doc.page.context().newPage();
		await viewport(old);
		await old.goto(citedUrl);
		await old
			.locator('td[aria-current="true"]')
			.getByText("60", { exact: true })
			.waitFor();
		if (evidence)
			await old.screenshot({
				path: `${evidence}/original-citation-${width}.png`,
			});
		await old.close();
		await doc.page.close();
		await sheet.page.close();
		console.log(
			`PASS ${width}px: 60 saved, rows 62–66 omitted, same pivot extended to 65, summary needs review, original citation still shows 60.`,
		);
	}
} finally {
	await tabs.stop();
}
