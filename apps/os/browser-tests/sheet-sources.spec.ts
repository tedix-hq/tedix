import assert from "node:assert/strict";
import { buildXlsx } from "../../api/src/lib/ooxml/xlsx";
import { startEditorTabs } from "./doc-editor-tabs";
import { sheetSourceHref } from "../src/lib/sheet-source-link";

function twoPagePdf() {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 5 0 R >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 6 0 R >>",
		"<< /Length 0 >>\nstream\nendstream",
		"<< /Length 21 >>\nstream\n0 0 180 150 re 0.5 g f\nendstream",
	];
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((body, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return String(offset).padStart(10, "0") + " 00000 n \n";
	});
	return Buffer.from(
		`${pdf}xref\n0 7\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
	);
}

const xlsx = await buildXlsx({
	kind: "sheet",
	columns: ["Item", "Price"],
	rows: [
		["Bolts", 131],
		["Nuts", 133],
	],
});
const sources = [
	{
		filename: "Offer.pdf",
		mimeType: "application/pdf",
		bytes: twoPagePdf(),
		format: "pdf",
		location: "2",
	},
	{
		filename: "Prices.xlsx",
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		bytes: Buffer.from(xlsx),
		format: "workbook",
		location: "Sheet1!B2:B3",
	},
	{
		filename: "Offer email.txt",
		mimeType: "text/plain",
		bytes: Buffer.from("Hello,\nBolts are 135 dollars.\nThank you."),
		format: "text",
		location: "2",
	},
] as const;

for (const width of [1280, 375]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		phone: width === 375 ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: { kind: "sheet", columns: ["Price"], rows: [[130], [131], [135]] },
	});
	try {
		const { frame, page } = await tabs.open();
		const workspace = new URL(page.url());
		const workspaceId = workspace.pathname.split("/").at(-1)!;
		const rpc = async (method: string, json: Record<string, unknown>) => {
			const response = await page.request.post(
				`${workspace.origin}/api/rpc/osWorkspaces/${method}`,
				{ data: { json } },
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		};
		const more = frame.getByRole("button", { name: "More actions" });
		const menu = frame.getByRole("menu", { name: "More actions" });
		for (const [
			row,
			{ filename, mimeType, bytes, format, location },
		] of sources.entries()) {
			const ticket = await rpc("resources/requestFileUpload", {
				workspaceId,
				filename,
				mimeType,
				size: bytes.length,
			});
			const part = await page.request.put(ticket.parts[0].url, { data: bytes });
			assert(part.ok());
			const { outputId } = await rpc("resources/confirmFileUpload", {
				workspaceId,
				resourceId: ticket.resourceId,
				parts: [await part.json()],
				document: true,
			});
			const cell = frame.locator(`td[data-row="${row}"][data-column="0"]`);
			await cell.click();
			await more.click();
			await menu.getByRole("menuitem", { name: "Attach source…" }).click();
			const form = frame.getByRole("dialog", {
				name: `Source for A${row + 1}`,
			});
			const fileLink = form.getByRole("textbox", { name: "File link" });
			const version = form.getByRole("spinbutton", { name: "File version" });
			const versionLink = `${workspace.origin}${sheetSourceHref({ outputId, revision: 1 })}`;
			if (row === 0) {
				await fileLink.fill(versionLink);
				assert.equal(await version.inputValue(), "1");
				await fileLink.fill(
					`${workspace.origin}/outputs/00000040-0000-4000-8000-000000000001`,
				);
				assert.equal(await version.inputValue(), "");
			}
			await fileLink.fill(versionLink);
			await form.getByRole("combobox", { name: "Format" }).selectOption(format);
			await form.locator('[name="location"]').fill(location);
			const formBox = await form.boundingBox();
			assert(formBox && formBox.x >= 0 && formBox.x + formBox.width <= width);
			const saved = tabs.waitForSave(page, (body) =>
				JSON.stringify(body).includes(outputId),
			);
			await form.getByRole("button", { name: "Save source" }).click();
			await saved;
			assert.equal(await cell.getAttribute("aria-description"), "Has a source");
			const formula = frame.getByRole("textbox", { name: "Formula bar" });
			const corrected = tabs.waitForSave(page, (body) =>
				JSON.stringify(body).includes('"input":"140"'),
			);
			await formula.fill("140");
			await formula.press("Enter");
			await corrected;
			const { content } = await tabs.saved();
			const cited = content.workbook.sheets[0].rows[row][0];
			assert.deepEqual(
				[cited.value, cited.source.outputId, cited.source.revision],
				[140, outputId, 1],
			);
			await cell.click();
			await more.click();
			const opened = page.context().waitForEvent("page");
			await menu.getByRole("menuitem", { name: "Open source" }).click();
			const source = await opened;
			try {
				await source
					.getByRole("heading", { name: "Original source" })
					.waitFor();
				await source
					.locator("figcaption")
					.filter({ hasText: filename })
					.waitFor();
				if (format === "pdf")
					await source.getByRole("img", { name: "PDF page 2" }).waitFor();
				if (format === "workbook") {
					const cells = source.locator("[data-source-cell]");
					await cells.last().waitFor();
					assert.deepEqual(await cells.allTextContents(), ["131", "133"]);
				}
				if (format === "text") {
					const passage = source.locator("mark");
					await passage.waitFor();
					assert.equal(await passage.textContent(), "Bolts are 135 dollars.");
				}
				assert(
					await source.evaluate(
						() =>
							document.documentElement.scrollWidth <=
							document.documentElement.clientWidth,
					),
				);
			} finally {
				await source.close();
			}
			const restricted = await page.context().newPage();
			try {
				// Fixture UI uses the owner session. Simulate a restricted reader's real
				// API refusal at each of the independent file access checks.
				const check = width === 375 ? "outputs/history" : "resources/getFile";
				let bytesRequested = false;
				await restricted.route("**/api/local-files/media/**", (route) => {
					bytesRequested = true;
					return route.abort();
				});
				await restricted.route(`**/api/rpc/osWorkspaces/${check}`, (route) =>
					route.fulfill({
						status: 403,
						json: {
							json: { code: "FORBIDDEN", status: 403, message: "Forbidden" },
						},
					}),
				);
				await restricted.goto(
					`${workspace.origin}${sheetSourceHref(cited.source)}`,
				);
				await restricted
					.getByText(/This (source|file) could not be (opened|loaded)/)
					.waitFor();
				assert.equal(bytesRequested, false);
			} finally {
				await restricted.close();
			}
		}
		console.log(
			`Sheet sources: PDF, XLSX and text at ${width}px; corrections retained each source and denied readers received no file.`,
		);
	} finally {
		await tabs.stop();
	}
}
