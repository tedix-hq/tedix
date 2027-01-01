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

for (const width of [1440, 375]) {
	const tabs = await startEditorTabs({
		kind: "sheet",
		desktopWidth: width,
		phone: width === 375 ? { width, height: 844 } : undefined,
		ready: "#formula:enabled",
		content: {
			kind: "sheet",
			columns: ["Price"],
			rows: [[130], [131], [135], [69]],
		},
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
		const jpeg = await page.evaluate(() => {
			const canvas = document.createElement("canvas");
			canvas.width = 640;
			canvas.height = 320;
			const ctx = canvas.getContext("2d")!;
			ctx.fillStyle = "#f8f4e9";
			ctx.fillRect(0, 0, 640, 320);
			ctx.fillStyle = "#2a3023";
			ctx.font = "bold 36px sans-serif";
			ctx.fillText("Birch Supply", 38, 60);
			ctx.font = "24px sans-serif";
			ctx.fillText("Fictional offer • 10 per box", 38, 110);
			ctx.fillStyle = "#ffe2a5";
			ctx.fillRect(282, 145, 320, 108);
			ctx.fillStyle = "#2a3023";
			ctx.font = "bold 58px sans-serif";
			ctx.fillText("€99", 310, 215);
			ctx.font = "24px sans-serif";
			ctx.fillText("per box", 444, 215);
			return canvas.toDataURL("image/jpeg").split(",")[1]!;
		});
		const photo = {
			filename: "Birch offer.jpg",
			mimeType: "image/jpeg",
			bytes: Buffer.from(jpeg, "base64"),
			format: "image",
			location: "",
		} as const;
		for (const [row, { filename, mimeType, bytes, format, location }] of [
			...sources,
			photo,
		].entries()) {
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
			let versionLink = `${workspace.origin}${sheetSourceHref({ outputId, revision: 1 })}`;
			if (format === "image") {
				const context = page.context();
				await context.grantPermissions(["clipboard-read", "clipboard-write"], {
					origin: workspace.origin,
				});
				const original = await context.newPage();
				try {
					const link = new URL(workspace);
					link.search = new URLSearchParams({
						workpiece: `output:${outputId}`,
					}).toString();
					await original.goto(link.href);
					await original
						.getByRole("button", { name: "Select photo area" })
						.click();
					const image = original.getByRole("img", { name: filename });
					await image.evaluate(async (element: HTMLImageElement) =>
						element.decode(),
					);
					const box = await image.boundingBox();
					assert(box);
					for (const [x, y] of [
						[0.43, 0.42],
						[0.95, 0.81],
					] as const) {
						const point = { x: box.width * x, y: box.height * y };
						if (width === 375) await image.tap({ position: point });
						else await image.click({ position: point });
					}
					await original
						.getByRole("button", { name: "Copy photo area link" })
						.click();
					await original.getByText("Photo area link copied").waitFor();
					versionLink = await original.evaluate(() =>
						navigator.clipboard.readText(),
					);
				} finally {
					await original.close();
				}
			}
			const cell = frame.locator(`td[data-row="${row}"][data-column="0"]`);
			await cell.click();
			await more.click();
			await menu.getByRole("menuitem", { name: "Attach source…" }).click();
			const form = frame.getByRole("dialog", {
				name: `Source for A${row + 1}`,
			});
			const fileLink = form.getByRole("textbox", { name: "File link" });
			const version = form.getByRole("spinbutton", { name: "File version" });
			if (row === 0) {
				await fileLink.fill(versionLink);
				assert.equal(await version.inputValue(), "1");
				await fileLink.fill(
					`${workspace.origin}/outputs/00000040-0000-4000-8000-000000000001`,
				);
				assert.equal(await version.inputValue(), "");
			}
			await fileLink.fill(versionLink);
			const formatField = form.getByRole("combobox", { name: "Format" });
			const locationField = form.locator('[name="location"]');
			if (format === "image") {
				assert.equal(await formatField.inputValue(), "image");
				assert.equal(await version.inputValue(), "1");
				const region = JSON.parse(
					new URL(versionLink).searchParams.get("sourceLocation")!,
				);
				assert(Math.abs(region.x - 43) <= 1 && Math.abs(region.y - 42) <= 1);
				assert(Math.abs(region.x + region.width - 95) <= 1);
				assert(Math.abs(region.y + region.height - 81) <= 1);
				assert.equal(
					await locationField.inputValue(),
					[region.x, region.y, region.width, region.height].join(", "),
				);
			} else {
				await formatField.selectOption(format);
				await locationField.fill(location);
			}
			const formBox = await form.boundingBox();
			assert(formBox && formBox.x >= 0 && formBox.x + formBox.width <= width);
			const saved = tabs.waitForSave(page, (body) =>
				JSON.stringify(body).includes(outputId),
			);
			await form.getByRole("button", { name: "Save source" }).click();
			await saved;
			assert.equal(await cell.getAttribute("aria-description"), "Has a source");
			const formula = frame.getByRole("textbox", { name: "Formula bar" });
			const correctedValue = format === "image" ? 99 : 140;
			const corrected = tabs.waitForSave(page, (body) =>
				JSON.stringify(body).includes(`"input":"${correctedValue}"`),
			);
			await formula.fill(String(correctedValue));
			await formula.press("Enter");
			await corrected;
			const { content } = await tabs.saved();
			const cited = content.workbook.sheets[0].rows[row][0];
			assert.deepEqual(
				[cited.value, cited.source.outputId, cited.source.revision],
				[correctedValue, outputId, 1],
			);
			if (format === "image")
				assert.deepEqual(
					cited.source.locator,
					JSON.parse(new URL(versionLink).searchParams.get("sourceLocation")!),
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
				if (format === "image") {
					const crop = source.locator("[data-photo-crop]");
					await crop.waitFor();
					const image = crop.getByRole("img", {
						name: `Selected area of ${filename}`,
					});
					assert(
						await image.evaluate(
							(element: HTMLImageElement) => element.naturalWidth > 0,
						),
					);
					const [cropBox, imageBox] = await Promise.all([
						crop.boundingBox(),
						image.boundingBox(),
					]);
					assert(
						cropBox &&
							imageBox &&
							cropBox.width < imageBox.width &&
							cropBox.height < imageBox.height,
					);
					assert(imageBox.x < cropBox.x && imageBox.y < cropBox.y);
					const proofDir = process.env.TEDIX_SHEET_SOURCE_PROOF_DIR;
					if (proofDir)
						await source.screenshot({
							path: `${proofDir}/photo-area-${width}.png`,
						});
					await source.getByRole("button", { name: "Show full photo" }).click();
					await source.getByRole("img", { name: filename }).waitFor();
					await source
						.getByRole("button", { name: "Show selected area" })
						.click();
					await crop.waitFor();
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
			`Sheet sources: PDF, XLSX, text and JPEG at ${width}px; corrections retained each source and denied readers received no file.`,
		);
	} finally {
		await tabs.stop();
	}
}
