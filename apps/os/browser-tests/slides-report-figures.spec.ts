import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

const tabs = await startEditorTabs({
	kind: "presentation",
	ready: ".slides-stage",
	content: {
		kind: "presentation",
		slides: [
			{ title: "Summary", bullets: ["Total was 52."] },
			{ title: "Last month", bullets: ["Historical: Total was 48."] },
			{
				title: "Speaker figures",
				bullets: [],
				notes: "Historical: Total was 48.\nTotal was 48.",
			},
			{ title: "Results", bullets: ["Total was 48. Total was 48."] },
		],
	},
});
try {
	const { output } = await tabs.createOutput("sheet", "Handoff figures", {
		kind: "sheet",
		columns: ["Label", "Value"],
		rows: [["Total", 52]],
	});
	const before = await tabs.saved();
	const { page, frame } = await tabs.open();
	const dialog = frame.getByRole("dialog", {
		name: "Check figures against a sheet",
	});
	const openCheck = async () => {
		await frame.getByRole("button", { name: "More", exact: true }).click();
		await frame
			.getByRole("menuitem", { name: "Check figures against a sheet" })
			.click();
	};
	const compare = dialog.getByRole("button", { name: "Compare figures" });
	const evidence = process.env.TEDIX_BROWSER_EVIDENCE_DIR;
	let exports = 0;
	await page.route("**/api/rpc/osWorkspaces/outputs/export", async (route) => {
		const { json } = route.request().postDataJSON();
		assert.equal(json.expectedRevision, before.revision);
		assert.equal(json.format, "pdf");
		exports++;
		await route.fulfill({
			json: {
				json: {
					revision: before.revision,
					format: "pdf",
					url: new URL("/os-exports/sample/slides.pdf", page.url()).href,
				},
			},
		});
	});
	await page.route("**/os-exports/sample/slides.pdf", (route) =>
		route.fulfill({ body: "%PDF-1.4", contentType: "application/pdf" }),
	);
	for (const width of [1440, 375]) {
		await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
		await openCheck();
		if (width === 1440) {
			await dialog
				.getByLabel("Sheet file")
				.selectOption({ label: "Handoff figures" });
			await dialog.getByLabel("Label and number range").fill("A1:B1");
		}
		await compare.click();
		await dialog.getByText("Checked: 4. Differences to review: 3.").waitFor();
		assert.equal(
			await dialog
				.getByText("Slide 4, element 2 · 48 in slides · 52 in sheet (B1)")
				.count(),
			2,
		);
		assert.equal(
			await dialog
				.getByText("Slide 3, speaker notes · 48 in slides · 52 in sheet (B1)")
				.count(),
			1,
		);
		assert(
			await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
		);
		if (evidence) {
			await dialog.getByRole("listitem").last().scrollIntoViewIfNeeded();
			await page.screenshot({
				path: `${evidence}/slides-figures-${width}.png`,
			});
		}
		await dialog.getByRole("button", { name: "Show in speaker notes" }).click();
		const notes = frame.getByRole("textbox", { name: "Speaker notes" });
		assert.equal(
			await notes.evaluate((node: HTMLTextAreaElement) =>
				node.value.slice(node.selectionStart, node.selectionEnd),
			),
			"Total was 48",
		);
		assert.equal(
			await notes.evaluate((node: HTMLTextAreaElement) => node.selectionStart),
			"Historical: Total was 48.\n".length,
		);
		await openCheck();
		await compare.click();
		await dialog.getByRole("button", { name: "Show on slide" }).last().click();
		assert.equal(await frame.locator("#slide-count").innerText(), "4 / 4");
		await frame.getByRole("button", { name: "More", exact: true }).click();
		const requested = page.waitForResponse(
			(response) => response.ok() && response.url().endsWith("/outputs/export"),
		);
		await frame.getByRole("menuitem", { name: "Download as PDF" }).click();
		await requested;
		await frame.getByText("PDF is ready", { exact: true }).waitFor();
		console.log(
			`Checked slide text, speaker notes, historical values, and the PDF export request at ${width}px.`,
		);
	}
	assert.equal(exports, 2);
	await page.route("**/api/rpc/osWorkspaces/outputs/get", (route) => {
		const request = route.request().postDataJSON()?.json;
		return request?.outputId === output.id && request.sheetSelection
			? route.fulfill({ status: 403, body: "Forbidden" })
			: route.continue();
	});
	await openCheck();
	await compare.click();
	await dialog
		.getByText(
			"Could not compare this sheet range. Check access and try again.",
		)
		.waitFor();
	assert.equal(await dialog.getByRole("listitem").count(), 0);
	assert.deepEqual(await tabs.saved(), before);
	console.log(
		"Denied source read shows no values. The saved deck and notes are unchanged.",
	);
} finally {
	await tabs.stop();
}
