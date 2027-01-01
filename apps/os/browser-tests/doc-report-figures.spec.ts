import assert from "node:assert/strict";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { startEditorTabs } from "./doc-editor-tabs";

const paragraph = (text: string) => ({
	type: "paragraph",
	attrs: { caption: null, indent: null, textAlign: null },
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
				paragraph("North was 150. North was 150."),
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
	// The sample API has no PDF renderer. Render the stored text in Chromium
	// and exercise the actual editor, export request and host preview.
	const pdfUrl = new URL("/os-exports/sample/Offer.pdf", page.url()).href;
	const printed = await page.context().newPage();
	await printed.evaluate(
		(text) => {
			document.body.innerText = text;
		},
		await editor.innerText(),
	);
	const bytes = await printed.pdf();
	await printed.close();
	let exports = 0;
	await page.route("**/api/rpc/osWorkspaces/outputs/export", async (route) => {
		const { json } = route.request().postDataJSON();
		assert.equal(json.expectedRevision, (await tabs.saved()).revision);
		assert.equal(json.format, "pdf");
		exports++;
		await route.fulfill({
			json: {
				json: { revision: json.expectedRevision, format: "pdf", url: pdfUrl },
			},
		});
	});
	await page.route("**/os-exports/sample/Offer.pdf", (route) =>
		route.fulfill({ body: bytes, contentType: "application/pdf" }),
	);
	const dialog = frame.getByRole("dialog", {
		name: "Check figures against a sheet",
	});
	const openCheck = async () => {
		await frame.getByRole("button", { name: "More", exact: true }).click();
		await frame
			.getByRole("menuitem", { name: "Check figures against a sheet" })
			.click();
	};
	const pdf = async () => {
		await editor.click();
		await page.keyboard.press("Control+p");
	};
	const reminder = frame.getByRole("dialog", { name: "Before PDF preview" });
	const preview = page.getByRole("dialog", { name: "Page preview" });
	const range = dialog.getByLabel("Label and number range");
	const evidence = process.env.TEDIX_BROWSER_EVIDENCE_DIR;
	for (const width of [1440, 375]) {
		await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
		await openCheck();
		if (width === 1440) {
			await dialog
				.getByLabel("Sheet file")
				.selectOption({ label: "December figures" });
			await range.fill("A2:B4");
		}
		await dialog
			.locator("select[name=tab] option:checked")
			.filter({ hasText: /Sheet/ })
			.waitFor({ state: "attached" });
		assert.equal(await dialog.getByLabel("Sheet file").inputValue(), output.id);
		assert.equal(await range.inputValue(), "A2:B4");
		await dialog.getByRole("button", { name: "Compare figures" }).click();
		await dialog.getByText(/^Checked: 3/).waitFor();
		await dialog.getByRole("button", { name: "Close" }).click();
		await frame.getByText("Saved", { exact: true }).waitFor();
		const saved = await tabs.saved();
		assert.deepEqual(saved.content.figureSource, {
			outputId: output.id,
			sheetId: revision.content.workbook.sheets[0].id,
			range: "A2:B4",
			revisionId: (await tabs.saved(output.id)).id,
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await pdf();
		await preview.waitFor();
		await preview.getByText("Download PDF").waitFor();
		if (evidence)
			await page.screenshot({ path: `${evidence}/unchanged-${width}.png` });
		await page.keyboard.press("Escape");
		await preview.waitFor({ state: "hidden" });
		const north = width === 375 ? 175 : 160;
		const write = await page.request.post(
			new URL("/api/rpc/osWorkspaces/outputs/setSheetRange", page.url()).href,
			{
				data: {
					json: {
						outputId: output.id,
						startRow: 1,
						startColumn: 1,
						cells: [[north]],
					},
				},
			},
		);
		assert(write.ok(), await write.text());
		await pdf();
		await reminder.getByText(/The sheet changed/).waitFor();
		assert.equal(exports, width === 375 ? 2 : 1);
		if (evidence)
			await page.screenshot({ path: `${evidence}/changed-${width}.png` });
		await reminder.getByRole("button", { name: "Recheck figures" }).click();
		await dialog.getByText("Checked: 3. Differences to review: 3.").waitFor();
		assert.equal(
			await dialog
				.getByText(`Report: 150 · Sheet B2: ${north}`, { exact: true })
				.count(),
			2,
		);
		if (evidence)
			await page.screenshot({ path: `${evidence}/differences-${width}.png` });
		assert.equal(
			await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
			true,
		);
		await dialog.getByRole("button", { name: "Show in report" }).last().click();
		await dialog.waitFor({ state: "hidden" });
		assert.equal(
			await editor.evaluate(() => getSelection()?.toString()),
			"North was 150",
		);
		assert.equal(await editor.evaluate(() => getSelection()?.anchorOffset), 15);
		console.log(
			`Saved range, unchanged PDF preview, changed-sheet reminder and three differing occurrences passed at ${width}px`,
		);
	}
	await page.route("**/api/rpc/osWorkspaces/outputs/get", (route) =>
		route.request().postDataJSON()?.json?.outputId === output.id
			? route.fulfill({ status: 403, body: "Forbidden" })
			: route.continue(),
	);
	await pdf();
	await reminder.getByText(/can’t access the saved sheet range/).waitFor();
	assert.equal(
		await reminder.getByRole("button", { name: "Recheck figures" }).count(),
		0,
	);
	assert(!/175|150/.test(await reminder.innerText()));
	if (evidence)
		await page.screenshot({ path: `${evidence}/no-access-375.png` });
	await reminder.getByRole("button", { name: "Continue to preview" }).click();
	await preview.waitFor();
	assert.deepEqual(
		(await tabs.saved()).content.richText,
		before.content.richText,
	);
	console.log(
		"Denied sheet read: no sheet values; author may continue to PDF. Document prose unchanged.",
	);
} finally {
	await tabs.stop();
}
