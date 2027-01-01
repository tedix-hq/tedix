import assert from "node:assert/strict";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { chromium, type Locator, type Page } from "playwright";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch({ headless: true });
	try {
		for (const width of [1440, 375]) {
			const phone = width === 375;
			const context = await browser.newContext({
				viewport: { width, height: 900 },
				isMobile: phone,
				hasTouch: phone,
			});
			try {
				const fixtureRpc = async (method: string, input: unknown) => {
					const response = await context.request.post(
						`${server.origin}/api/rpc/${method}`,
						{ data: { json: input } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				};
				const rpc = (method: string, input: unknown) =>
					fixtureRpc(`osWorkspaces/${method}`, input);
				const { workspace } = await rpc("workspaces/create", {
					name: "Fictional annual report",
					visibility: "private",
				});
				const workspaceId: string = workspace.id;
				const columns = ["Month", "Revenue", "Expenses"];
				const content = {
					kind: "sheet" as const,
					columns,
					rows: [
						columns,
						["Jan", 110, 80],
						["Feb", 160, 90],
						["Mar", 220, 100],
					],
				};
				const workbook = workbookFromProjection(content);
				workbook.sheets[0]!.charts = [
					{
						id: "revenue",
						type: "column",
						title: "Monthly revenue",
						range: "A1:B4",
						x: 24,
						y: 125,
						width: 282,
						height: 225,
						firstRowHeaders: true,
						firstColLabels: true,
						legend: true,
						xAxisTitle: "",
						yAxisTitle: "",
						smooth: false,
						showValues: true,
					},
					{
						id: "expenses",
						type: "line",
						title: "Monthly expenses",
						range: "A1:C4",
						x: 24,
						y: 370,
						width: 282,
						height: 225,
						firstRowHeaders: true,
						firstColLabels: true,
						legend: true,
						xAxisTitle: "",
						yAxisTitle: "",
						smooth: false,
					},
				];
				const create = async (
					kind: "sheet" | "document",
					title: string,
					content: unknown,
				) => {
					const { output } = await rpc("outputs/create", {
						workspaceId,
						kind,
						title,
						content,
					});
					await installFixtureEditor(fixtureRpc, workspaceId, output.id, kind);
					return output.id as string;
				};
				const sheetId = await create("sheet", "Monthly accounts", {
					...content,
					workbook,
				});
				const docId = await create("document", "Annual report", {
					kind: "document",
					blocks: [
						{ type: "heading", level: 1, text: "Annual report" },
						{ type: "paragraph", text: "Fictional monthly figures" },
						{ type: "paragraph", text: "Revenue overview" },
						{ type: "paragraph", text: "Expense overview" },
					],
				});
				const open = async (id: string) => {
					const page = await context.newPage();
					await page.goto(
						`${server.origin}/workspace/${workspaceId}?workpiece=output%3A${id}&pane=workpiece`,
						{ waitUntil: "domcontentloaded" },
					);
					return page;
				};
				const frame = (page: Page) =>
					page
						.frameLocator('iframe[title]:not([title=""])')
						.first()
						.frameLocator("iframe");
				const activate = (control: Locator) =>
					phone ? control.tap() : control.click();
				let sheet = await open(sheetId);
				const doc = await open(docId);
				const report = frame(doc).locator(".tiptap");
				const pictures = report.locator("img");
				const captions = report.locator(".doc-caption");
				const copy = async (name: string) => {
					await sheet.bringToFront();
					await activate(
						frame(sheet)
							.getByRole("region", { name })
							.getByRole("button", { name: "Copy chart" }),
					);
					await frame(sheet)
						.getByText(/Chart copied. Paste in Docs/)
						.waitFor();
				};
				const paste = async (position: Locator) => {
					await doc.bringToFront();
					await activate(position);
					if (await position.evaluate((node) => node.tagName === "P"))
						await doc.keyboard.press("End");
					const save = doc.waitForResponse(
						(response) =>
							response.ok() &&
							response.url().endsWith("/osWorkspaces/outputs/patch"),
					);
					await doc.keyboard.press("ControlOrMeta+V");
					await frame(doc)
						.getByText(/Sheet snapshot added. To refresh it/)
						.waitFor();
					await save;
				};
				const rendered = () =>
					pictures.evaluateAll(async (nodes) =>
						Promise.all(
							nodes.map(async (node) => {
								const image = node as HTMLImageElement;
								await image.decode();
								const { left, right, width } = image.getBoundingClientRect();
								return {
									src: image.src,
									naturalWidth: image.naturalWidth,
									left,
									right,
									width,
									viewport: innerWidth,
								};
							}),
						),
					);
				const revenue = report.getByText("Revenue overview", { exact: true });
				await activate(revenue);
				if (phone) {
					await activate(
						frame(doc).getByRole("button", { name: "Insert", exact: true }),
					);
				} else {
					await doc.keyboard.press("Home");
					await doc.keyboard.type("/");
				}
				const insert = frame(doc).getByRole("listbox", { name: "Insert" });
				const chartOption = insert.getByRole("option", {
					name: /Chart from Sheets/,
				});
				const instructions =
					/In Sheets, choose Copy on the chart. Return here and paste/;
				await chartOption.getByText(instructions).waitFor();
				const evidence = process.env.TEDIX_BROWSER_EVIDENCE_DIR;
				if (evidence) {
					await chartOption.scrollIntoViewIfNeeded();
					await doc.screenshot({
						path: `${evidence}/chart-insert-${width}.png`,
					});
				}
				await activate(chartOption);
				await frame(doc)
					.getByRole("status")
					.filter({ hasText: instructions })
					.waitFor();
				assert.equal(await pictures.count(), 0);
				await copy("Monthly revenue");
				await paste(revenue);
				await copy("Monthly expenses");
				await paste(report.getByText("Expense overview", { exact: true }));
				assert.deepEqual(await captions.allTextContents(), [
					"Monthly revenue · Sheet snapshot",
					"Monthly expenses · Sheet snapshot",
				]);
				const initial = await rendered();
				assert.equal(initial.length, 2);
				assert(
					initial.every(
						(image) =>
							image.src.startsWith("data:image/png;") &&
							image.naturalWidth === 960 &&
							image.width >= 265 &&
							image.left >= 0 &&
							image.right <= image.viewport + 1,
					),
				);
				await rpc("outputs/setSheetRange", {
					outputId: sheetId,
					startRow: 2,
					startColumn: 1,
					cells: [[190]],
				});
				await sheet.close();
				sheet = await open(sheetId);
				await frame(sheet)
					.getByRole("region", { name: "Monthly revenue" })
					.locator("svg text")
					.getByText("190", { exact: true })
					.waitFor();
				assert.deepEqual(
					(await rendered()).map(({ src }) => src),
					initial.map(({ src }) => src),
				);
				await copy("Monthly revenue");
				await paste(pictures.first());
				assert.deepEqual(await captions.allTextContents(), [
					"Monthly revenue · Sheet snapshot",
					"Monthly expenses · Sheet snapshot",
				]);
				const refreshed = await rendered();
				assert.notEqual(refreshed[0]?.src, initial[0]?.src);
				assert.equal(refreshed[1]?.src, initial[1]?.src);
				// A Doc snapshot can still be read when the Sheet cannot be opened.
				let docSourceReads = 0;
				await context.route(
					"**/api/rpc/osWorkspaces/outputs/get",
					async (route) => {
						if (route.request().postDataJSON()?.json?.outputId === sheetId) {
							if (route.request().frame().page() === doc) docSourceReads++;
							await route.fulfill({ status: 403 });
						} else await route.continue();
					},
				);
				await Promise.all([
					sheet.waitForResponse(
						(r) => r.url().endsWith("/outputs/get") && r.status() === 403,
					),
					sheet.reload({ waitUntil: "domcontentloaded" }),
				]);
				await sheet.close();
				await doc.reload({ waitUntil: "domcontentloaded" });
				await captions.last().waitFor();
				assert.deepEqual(
					(await rendered()).map(({ src }) => src),
					refreshed.map(({ src }) => src),
				);
				assert.equal(docSourceReads, 0);
				if (evidence) {
					if (!phone) await doc.setViewportSize({ width, height: 1280 });
					await doc.screenshot({
						path: `${evidence}/chart-report-${width}.png`,
					});
					if (phone) {
						await captions.last().scrollIntoViewIfNeeded();
						await doc.screenshot({
							path: `${evidence}/chart-report-375-scrolled.png`,
						});
					}
				}
				console.log(
					`PASS ${width}px: found chart instructions in Insert before copying, two captioned snapshots, February correction 160 → 190, one replaced image, no source read on reopen.`,
				);
			} finally {
				await context.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
