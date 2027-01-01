import assert from "node:assert/strict";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { chromium } from "playwright";
import { SAMPLE_SHARE_SESSION_HEADER } from "../src/shared/sample-share-session";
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
				paragraph("Annual revenue was 18600."),
				paragraph("July revenue was 1600."),
				paragraph("Costs were 10500."),
				paragraph("Margin was 200."),
				paragraph("Historical: Revenue was 13000."),
				paragraph("Net was 8,100."),
			],
		},
	},
});
try {
	const createSheet = (title: string, rows: (string | number)[][]) => {
		const content = {
			kind: "sheet" as const,
			columns: ["Label", "Value"],
			rows,
		};
		return tabs.createOutput("sheet", title, {
			...content,
			workbook: evaluateWorkbook(workbookFromProjection(content)),
		});
	};
	const annual = await createSheet("Annual figures", [
		["Month", "Revenue"],
		...[
			"Jan",
			"Feb",
			"Mar",
			"Apr",
			"May",
			"Jun",
			"Jul",
			"Aug",
			"Sep",
			"Oct",
			"Nov",
			"Dec",
		].map((month) => [
			month,
			month === "Jul" ? 1600 : month === "Dec" ? 1500 : 1550,
		]),
		["Revenue", "=SUM(B2:B13)"],
		["Margin", 200],
		["Margin", 310],
	]);
	const july = await createSheet("July figures", [
		["Label", "Value"],
		["Revenue", 1600],
	]);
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
	const choose = async (title: string, address: string) => {
		await dialog.getByLabel("Sheet file").selectOption({ label: title });
		await dialog
			.locator("select[name=tab] option:checked")
			.filter({ hasText: /Sheet/ })
			.waitFor({ state: "attached" });
		await range.fill(address);
	};
	const openCell = async (
		button: ReturnType<typeof dialog.getByRole>,
		id: string,
		cell: string,
		value: number,
		width: number,
		name: string,
	) => {
		const opened = page.context().waitForEvent("page");
		await button.click();
		const source = await opened;
		try {
			await source.setViewportSize({
				width,
				height: width === 375 ? 667 : 900,
			});
			const matched = source.locator('td[aria-current="true"]');
			await matched.getByText(String(value), { exact: true }).waitFor();
			const url = new URL(source.url());
			assert.equal(url.pathname, `/outputs/${id}`);
			assert.equal(
				url.searchParams.get("cell")?.split(":").slice(1).join(":"),
				cell,
			);
			if (evidence)
				await source.screenshot({ path: `${evidence}/${name}-${width}.png` });
			return source.url();
		} finally {
			await source.close();
		}
	};
	const shareResponse = await page.request.post(
		new URL("/api/rpc/osShares/shares/people/add", page.url()).href,
		{
			data: {
				json: {
					resourceType: "output",
					resourceId: tabs.outputId,
					person: "kai@example.test",
					fileRole: "view",
				},
			},
		},
	);
	assert(shareResponse.ok(), await shareResponse.text());
	const { json: grant } = await shareResponse.json();
	const writeJuly = async (julyValue: number) => {
		const write = await page.request.post(
			new URL("/api/rpc/osWorkspaces/outputs/setSheetRange", page.url()).href,
			{
				data: {
					json: {
						outputId: july.output.id,
						startRow: 1,
						startColumn: 1,
						cells: [[julyValue]],
					},
				},
			},
		);
		assert(write.ok(), await write.text());
	};
	const guestBrowser = await chromium.launch({ headless: true });
	try {
		for (const width of [1440, 375]) {
			await page.setViewportSize({ width, height: width === 375 ? 667 : 900 });
			if (width === 375) await writeJuly(1600);
			await openCheck();
			if (width === 1440) {
				await choose("July figures", "A2:B2");
				await dialog.getByRole("button", { name: "Add this range" }).click();
				await choose("Annual figures", "A14:B16");
			}
			await dialog
				.locator("select[name=tab] option:checked")
				.filter({ hasText: "Sheet1" })
				.waitFor({ state: "attached" });
			assert.equal(
				await dialog.getByLabel("Sheet file").inputValue(),
				annual.output.id,
			);
			assert.equal(await range.inputValue(), "A14:B16");
			await dialog.getByRole("button", { name: "Compare figures" }).click();
			await dialog.getByText(/^Checked: 2\./).waitFor();
			await dialog.getByText("Costs were 10500", { exact: true }).waitFor();
			await dialog.getByText("Not checked: no source label matches").waitFor();
			await dialog.getByText("Not checked: the source is ambiguous").waitFor();
			await dialog.getByText("Skipped: marked historical").waitFor();
			await dialog
				.getByText("Not checked: use a label and a plain number")
				.waitFor();
			assert(
				await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
			);
			const claim = (phrase: string) =>
				dialog.locator(":scope > ul > li").filter({ hasText: phrase });
			const total = claim("Annual revenue was 18600");
			const month = claim("July revenue was 1600");
			const annualUrl = await openCell(
				total.getByRole("button", { name: "Annual figures · Sheet1!B14" }),
				annual.output.id,
				"0:13:1",
				18600,
				width,
				"annual-source",
			);
			const julyUrl = await openCell(
				month.getByRole("button", { name: "July figures · Sheet1!B2" }),
				july.output.id,
				"0:1:1",
				1600,
				width,
				"july-source",
			);
			await total.getByText("Contributors and original sources").click();
			assert.equal(await total.locator("details button").count(), 12);
			await openCell(
				total.getByRole("button", { name: "Annual figures · Sheet1!B8" }),
				annual.output.id,
				"0:7:1",
				1600,
				width,
				"annual-contributor",
			);
			if (evidence)
				await page.screenshot({ path: `${evidence}/results-${width}.png` });

			const guest = await guestBrowser.newPage({
				viewport: { width, height: 800 },
			});
			try {
				await guest.goto(grant.url);
				const email = "kai@example.test";
				await guest
					.getByRole("textbox", { name: "Email", exact: true })
					.fill(email);
				await guest.getByRole("button", { name: "Show sample code" }).click();
				const code = guest.getByText(/^Sample code: \d{6}$/);
				await code.waitFor();
				await guest
					.getByRole("textbox", { name: "6-digit code" })
					.fill((await code.innerText()).match(/\d{6}$/)![0]);
				await guest.getByRole("button", { name: "Open shared link" }).click();
				await guest
					.getByText("July revenue was 1600.", { exact: true })
					.waitFor();
				const publicId = new URL(grant.url).pathname.split("/")[2]!;
				const token = await guest.evaluate(
					(id) => sessionStorage.getItem(`tedix.os.share.${id}`),
					publicId,
				);
				assert(token);
				for (const href of [annualUrl, julyUrl]) {
					const url = new URL(href);
					const outputId = url.pathname.split("/").at(-1);
					for (const [method, input] of [
						["get", { outputId }],
						[
							"history",
							{
								outputId,
								revision: Number(url.searchParams.get("sourceVersion")),
							},
						],
					] as const) {
						const response = await guest.request.post(
							`${url.origin}/api/rpc/osWorkspaces/outputs/${method}`,
							{
								headers: { [SAMPLE_SHARE_SESSION_HEADER]: token },
								data: { json: input },
							},
						);
						assert.equal(response.status(), 403);
					}
				}
			} finally {
				await guest.close();
			}

			await dialog.getByRole("button", { name: "Close" }).click();
			await frame.getByText("Saved", { exact: true }).waitFor();
			const saved = await tabs.saved();
			assert.deepEqual(saved.content.figureSource, {
				outputId: annual.output.id,
				sheetId: annual.revision.content.workbook.sheets[0].id,
				range: "A14:B16",
				revisionId: (await tabs.saved(annual.output.id)).id,
				additional: [
					{
						outputId: july.output.id,
						sheetId: july.revision.content.workbook.sheets[0].id,
						range: "A2:B2",
						revisionId: (await tabs.saved(july.output.id)).id,
					},
				],
			});
			await page.reload({ waitUntil: "domcontentloaded" });
			await pdf();
			await preview.waitFor();
			await preview.getByText("Download PDF").waitFor();
			await page.keyboard.press("Escape");
			await preview.waitFor({ state: "hidden" });

			const julyValue = width === 1440 ? 1650 : 1700;
			await writeJuly(julyValue);
			await pdf();
			await reminder.getByText(/The sheet changed/).waitFor();
			assert.equal(exports, width === 375 ? 2 : 1);
			await reminder.getByRole("button", { name: "Recheck figures" }).click();
			await dialog
				.getByText("Checked: 2. Differences to review: 1. Not checked: 4.")
				.waitFor();
			await month
				.getByText(`Report: 1600 · Sheet: ${julyValue}`, { exact: true })
				.waitFor();
			await total.getByText("Matches source").waitFor();
			if (evidence) {
				await month.scrollIntoViewIfNeeded();
				await page.screenshot({ path: `${evidence}/changed-${width}.png` });
			}
			await month.getByRole("button", { name: "Show in report" }).click();
			await dialog.waitFor({ state: "hidden" });
			assert.equal(
				await editor.evaluate(() => getSelection()?.toString()),
				"July revenue was 1600",
			);
			console.log(
				`PASS ${width}px: two exact source cells, twelve annual contributors, skipped claims, changed July source, report-only guest denied source and history reads.`,
			);
		}
	} finally {
		await guestBrowser.close();
	}

	await page.route("**/api/rpc/osWorkspaces/outputs/get", (route) =>
		route.request().postDataJSON()?.json?.outputId === july.output.id
			? route.fulfill({ status: 403, body: "Forbidden" })
			: route.continue(),
	);
	await pdf();
	await reminder.getByText(/can’t access the saved sheet range/).waitFor();
	assert.equal(
		await reminder.getByRole("button", { name: "Recheck figures" }).count(),
		0,
	);
	await reminder.getByRole("button", { name: "Continue to preview" }).click();
	await preview.waitFor();
	assert.deepEqual(
		(await tabs.saved()).content.richText,
		before.content.richText,
	);
	console.log(
		"PASS: a revoked source read shows no values, and PDF preview and saved report prose remain available.",
	);
} finally {
	await tabs.stop();
}
