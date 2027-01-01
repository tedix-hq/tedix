import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { chromium, type Locator } from "playwright";
import { startFixtureServer } from "./fixture-server";

const customers = [
	"Full name,Joined,Phone,Email",
	"  Ada   van Rossum  ,2024-02-29,,pair@example.test",
	"Grace Hopper,03/07/2025,   , PAIR@example.test ",
	"Prince,31.12.2025,0,skip@example.test",
	'"Smith, Jo",31/02/2027,555-0134,SKIP@example.test',
	"Lin Chen,04/09/2025,555-0135,",
	"Sam Lee,12/31/2025,555-0136,",
	...Array.from(
		{ length: 294 },
		(_, index) =>
			`First Last-${index},2025-01-20,555-0100,c${index}@example.test`,
	),
].join("\n");

const invoices = [
	"Invoice ID,EUR Amount,USD Amount,Due date",
	'0001,"€100,25","100.25",2024-02-29',
	'0002,"1.234,56","1,234.56",31.12.2025',
	'0003,"100.25","100,25",03/07/2025',
	'0004,"1.234","1,234",2025-02-29',
	"0005,,,",
	"0006,nope,$50,12/31/2025",
	'0007,"-€2,50","USD -2.50",13/07/2025',
	"0008,40,0,2025-12-31",
	...Array.from(
		{ length: 52 },
		(_, index) =>
			`${String(index + 9).padStart(4, "0")},"1,00","2.00",2025-12-31`,
	),
].join("\n");

async function previewInvoiceConversion(dialog: Locator) {
	const preview = dialog.getByRole("button", { name: "Preview cleanup" });
	const apply = dialog.getByRole("button", { name: "Apply cleanup" });
	await dialog.getByLabel("First row contains headers").check();
	for (const [index, [column, format]] of [
		["B — EUR Amount", "de-DE"],
		["C — USD Amount", "en-US"],
		["D — Due date", "dmy"],
		["A — Invoice ID", "en-US"],
	].entries()) {
		await dialog
			.getByRole("button", { name: "Convert an amount or date column" })
			.click();
		await dialog
			.getByLabel("Column to convert")
			.nth(index)
			.selectOption({ label: column! });
		await dialog.getByLabel("Input format").nth(index).selectOption(format!);
	}
	await preview.click();
	await dialog.getByText("60 rows checked. Nothing has changed.").waitFor();
	const dateFormat = dialog.getByLabel("Input format").nth(2);
	await dateFormat.selectOption("mdy");
	assert(await apply.isDisabled());
	await dateFormat.selectOption("dmy");
	await preview.click();
	for (const { heading, ready, rows } of [
		{
			heading: "B — EUR Amount · German amount (1.234,56)",
			ready: 56,
			rows: [
				/€100,25 → .*100\.25/,
				/100\.25 → does not match/,
				/1\.234 → ambiguous/,
				/\(blank\) → blank/,
				/nope → invalid/,
			],
		},
		{
			heading: "C — USD Amount · US amount (1,234.56)",
			ready: 56,
			rows: [/100\.25 → 100\.25/, /1,234 → ambiguous/],
		},
		{
			heading: "D — Due date · Date · day/month/year",
			ready: 56,
			rows: [
				/2024-02-29 → /,
				/03\/07\/2025 → ambiguous/,
				/2025-02-29 → invalid/,
				/12\/31\/2025 → does not match/,
			],
		},
		{
			heading: "A — Invoice ID · US amount (1,234.56)",
			ready: 0,
			rows: [/0001 → leading zeros/],
		},
	]) {
		const section = dialog
			.getByRole("heading", { name: heading, exact: true })
			.locator("..");
		await section
			.getByText(`${ready} ready to convert; ${60 - ready} kept as entered`, {
				exact: false,
			})
			.waitFor();
		const details = section.locator("details");
		await details.getByText("See row-by-row preview", { exact: true }).click();
		for (const row of rows) await details.getByText(row).waitFor();
		if (heading.startsWith("B —")) {
			await details.getByRole("button", { name: "Show more rows" }).click();
			await details.getByText(/Row 61: 1,00 → 1\.00/).waitFor();
		}
		await details.getByText("See row-by-row preview", { exact: true }).click();
	}
}

function assertInvoiceConversion(content: SheetContent) {
	const rows = content.workbook!.sheets[0]!.rows;
	assert.equal(rows[1]?.[0]?.value, "0001");
	assert.equal(rows[1]?.[4]?.format?.currency, "EUR");
	assert.equal(rows[7]?.[5]?.format?.currency, "USD");
	assert.equal(rows[1]?.[6]?.format?.numberFormat, "date");
	assert.deepEqual(
		content.rows.slice(1, 9).map((row) => row.slice(4)),
		[
			[100.25, 100.25, 45351],
			[1234.56, 1234.56, 46022],
			[null, null, null],
			[null, null, null],
			[null, null, null],
			[null, null, null],
			[-2.5, -2.5, 45851],
			[40, 0, 46022],
		],
	);
	const cents = (index: number) =>
		content.rows.slice(1).reduce((sum, row) => {
			const amount = row[index];
			return sum + (typeof amount === "number" ? Math.round(amount * 100) : 0);
		}, 0);
	assert.equal(cents(4), 142431);
	assert.equal(cents(5), 143631);
}

const server = await startFixtureServer();
try {
	const browser = await chromium.launch({ headless: true });
	try {
		for (const { width, filename, csv } of [1280, 375].flatMap((width) => [
			{ width, filename: "Customers.csv", csv: customers },
			{ width, filename: "Invoices.csv", csv: invoices },
		])) {
			const isInvoice = csv === invoices;
			const phone = width === 375;
			const context = await browser.newContext({
				viewport: { width, height: 844 },
				isMobile: phone,
				hasTouch: phone,
				reducedMotion: "reduce",
			});
			try {
				await context.route(/^https?:/, (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				const rpc = async (method: string, json: unknown) => {
					const response = await context.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				};
				const { workspace } = await rpc("workspaces/create", {
					name: "Customer list",
					visibility: "private",
				});
				const workspaceId = workspace.id;
				const ticket = await rpc("resources/requestFileUpload", {
					workspaceId,
					filename,
					mimeType: "text/csv",
					size: Buffer.byteLength(csv),
				});
				const part = await context.request.put(ticket.parts[0].url, {
					data: Buffer.from(csv),
				});
				assert(part.ok());
				const { outputId: originalId } = await rpc(
					"resources/confirmFileUpload",
					{
						workspaceId,
						resourceId: ticket.resourceId,
						parts: [await part.json()],
						document: true,
					},
				);
				const original = () => rpc("outputs/get", { outputId: originalId });
				const originalRevision = (await original()).currentRevision;

				const page = await context.newPage();
				await page.goto(
					`${server.origin}/workspace/${workspaceId}?workpiece=output%3A${originalId}&pane=workpiece`,
					{ waitUntil: "domcontentloaded" },
				);
				const copyButton = page.getByRole("button", {
					name: "Make an editable copy",
				});
				const created = page.waitForResponse(
					(response) =>
						response.url().endsWith("/api/rpc/osWorkspaces/outputs/create") &&
						response.ok(),
				);
				const installed = page.waitForResponse((response) =>
					response
						.url()
						.endsWith("/api/rpc/osWorkspaces/gadgets/installOutputEditor"),
				);
				await copyButton.click({ timeout: 60_000 });
				const { output } = (await (await created).json()).json;
				const installation = await installed;
				assert(installation.ok(), await installation.text());
				assert.notEqual(output.id, originalId);
				const saved = async () => {
					const { currentRevision } = await rpc("outputs/get", {
						outputId: output.id,
					});
					return {
						...currentRevision,
						content: currentRevision.content as SheetContent,
					};
				};
				const before = await saved();
				const frame = page
					.frameLocator('iframe[title]:not([title=""])')
					.first()
					.frameLocator("iframe");
				await frame.locator("#formula:enabled").waitFor({ timeout: 60_000 });
				const more = frame.getByRole("button", { name: "More actions" });
				await (phone ? more.tap() : more.click());
				await frame
					.getByRole("menuitem", { name: "Clean up columns…" })
					.click();
				const dialog = frame.getByRole("dialog", { name: "Clean up columns" });
				const apply = dialog.getByRole("button", { name: "Apply cleanup" });
				const preview = dialog.getByRole("button", { name: "Preview cleanup" });
				assert(await apply.isDisabled());
				if (isInvoice) {
					await previewInvoiceConversion(dialog);
				} else {
					await dialog
						.getByLabel("Full name column")
						.selectOption({ label: "A" });
					await dialog
						.getByLabel("Date text column")
						.selectOption({ label: "B" });
					await dialog
						.getByLabel("Column to check for blanks")
						.selectOption({ label: "C" });
					await dialog
						.getByLabel("Duplicate key column")
						.selectOption({ label: "D" });
					await dialog.getByLabel("First row contains headers").check();
					await preview.click();
					await dialog
						.getByRole("status")
						.getByText(/choose at least one column and an input date order/i)
						.waitFor();
					await dialog.getByLabel("Input date order").selectOption("dmy");
					await dialog.getByLabel("Output date format").selectOption("dmy");
					await preview.click();
					await dialog
						.getByText("300 rows checked. Nothing has changed.")
						.waitFor();
					await dialog
						.getByText("298 names ready to split; 2 left as entered")
						.waitFor();
					await dialog
						.getByText("297 dates ready to format; 3 to review")
						.waitFor();
					await dialog.getByText("2 blanks to mark").waitFor();
					const blankRows = dialog.locator("details").filter({
						hasText: "See rows with blanks",
					});
					await blankRows
						.getByText("See rows with blanks", { exact: true })
						.click();
					await blankRows.getByText("Row 2", { exact: true }).waitFor();
					assert.deepEqual(await blankRows.locator("p").allTextContents(), [
						"Row 2",
						"Row 3",
					]);
					await dialog.getByText("2 duplicate groups across 4 rows").waitFor();
				}
				const box = await dialog.boundingBox();
				assert(box && box.x >= 0 && box.x + box.width <= width);
				assert(
					await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
				);
				assert.equal((await saved()).id, before.id);

				if (!isInvoice) {
					await dialog.getByText("Review dates", { exact: true }).click();
					const ambiguous = dialog.getByLabel("Row 3: 03/07/2025", {
						exact: true,
					});
					assert.deepEqual(
						await ambiguous.locator("option").allTextContents(),
						["Leave unresolved", "03/07/2025", "07/03/2025"],
					);
					await ambiguous.selectOption("07/03/2025");
					await dialog.getByText("Row 5: 31/02/2027 — unreadable").waitFor();
					await dialog
						.getByRole("checkbox", {
							name: "Mark pair@example.test (rows 2, 3)",
						})
						.check();
					assert.equal(
						await dialog
							.getByRole("checkbox", {
								name: "Mark skip@example.test (rows 4, 5)",
							})
							.isChecked(),
						false,
					);
				}
				const save = async () => {
					const response = await page.waitForResponse((response) =>
						response.url().endsWith("/api/rpc/osWorkspaces/outputs/patch"),
					);
					assert(response.ok(), await response.text());
				};
				const applied = save();
				await apply.click();
				await applied;
				const after = await saved();
				assert.equal(after.revision, before.revision + 1);
				const rows = after.content.rows;
				assert.equal(rows.length, before.content.rows.length);
				assert.deepEqual(
					rows.map((row) => row.slice(0, 4)),
					before.content.rows,
				);
				if (isInvoice) {
					assertInvoiceConversion(after.content);
				} else {
					assert.deepEqual(
						rows.slice(0, 7).map((row) => row.slice(4)),
						[
							[
								"Name: first word",
								"Name: rest",
								"Normalized date",
								"Blank check",
								"Duplicate group",
							],
							["Ada", "van Rossum", "29/02/2024", "Blank", "Group 1"],
							["Grace", "Hopper", "07/03/2025", "Blank", "Group 1"],
							[null, null, "31/12/2025", null, null],
							[null, null, null, null, null],
							["Lin", "Chen", null, null, null],
							["Sam", "Lee", "31/12/2025", null, null],
						],
					);
					assert.deepEqual(rows.at(-1)?.slice(4), [
						"First",
						"Last-293",
						"20/01/2025",
						null,
						null,
					]);
				}
				const undone = save();
				if (phone) {
					await more.tap();
					await frame
						.getByRole("menuitem", { name: "Undo", exact: true })
						.tap();
				} else {
					await frame
						.getByRole("button", { name: "Undo", exact: true })
						.click();
				}
				await undone;
				const restored = await saved();
				assert.equal(restored.revision, after.revision + 1);
				assert.deepEqual(restored.content, before.content);
				if (!isInvoice) {
					const range = frame.getByRole("textbox", { name: "Cell or range" });
					await range.fill("B3");
					await range.press("Enter");
					const openMore = () => (phone ? more.tap() : more.click());
					const menuItem = (name: string) =>
						frame.getByRole("menuitem", { name, exact: true });
					await openMore();
					const marked = save();
					await menuItem("Set column to dates (row 1 is a header)").click();
					await marked;
					assert.equal(
						(await saved()).content.workbook?.sheets[0]?.columns[1]
							?.dateValidation,
						"afterHeader",
					);
					await page.reload({ waitUntil: "domcontentloaded" });
					await frame
						.getByRole("gridcell", { name: /B5: 31\/02\/2027.*Invalid date/ })
						.waitFor();
					await frame
						.getByRole("gridcell", { name: /B3: 03\/07\/2025.*Ambiguous date/ })
						.waitFor();
					await frame
						.getByRole("gridcell", { name: "B1: Joined", exact: true })
						.waitFor();
					await frame
						.getByRole("gridcell", { name: "A5: Smith, Jo", exact: true })
						.waitFor();
					await range.fill("B3");
					await range.press("Enter");
					await openMore();
					await menuItem("Use 2025-03-07 as the date").waitFor();
					const resolved = save();
					await menuItem("Use 2025-07-03 as the date").click();
					await resolved;
					await frame
						.getByRole("gridcell", { name: "B3: 2025-07-03", exact: true })
						.waitFor();
					const sorted = save();
					const sort = frame.getByRole("button", {
						name: "Sort A to Z",
						exact: true,
					});
					if (await sort.isVisible()) await sort.click();
					else {
						await openMore();
						await menuItem("Sort A to Z").click();
					}
					const sortDialog = frame.getByRole("dialog", { name: "Sort A to Z" });
					assert(
						await sortDialog
							.getByRole("checkbox", { name: "First row contains headers" })
							.isChecked(),
					);
					await sortDialog
						.getByRole("button", { name: "Sort", exact: true })
						.click();
					await sorted;
					const sortedRows = (await saved()).content.rows;
					assert.equal(sortedRows[0]?.[1], "Joined");
					assert.equal(sortedRows[1]?.[1], "2024-02-29");
					assert.deepEqual(
						sortedRows.slice(-2).map((row) => row.slice(0, 2)),
						[
							["Smith, Jo", "31/02/2027"],
							["Lin Chen", "04/09/2025"],
						],
					);
					await openMore();
					const removed = save();
					await menuItem("Remove date validation").click();
					await removed;
					const plain = await saved();
					assert.equal(
						plain.content.workbook?.sheets[0]?.columns[1]?.dateValidation,
						undefined,
					);
					assert.deepEqual(plain.content.rows, sortedRows);
					console.log(
						`Date validation at ${width}px: persisted, resolved, sorted and removed.`,
					);
				}
				assert.deepEqual((await original()).currentRevision, originalRevision);
				const file = await rpc("resources/getFile", {
					workspaceId,
					resourceId: ticket.resourceId,
				});
				const bytes = await context.request.get(
					new URL(file.url, server.origin).href,
				);
				assert(bytes.ok());
				assert.equal(await bytes.text(), csv);
				console.log(
					`Sheet cleanup at ${width}px: ${filename}, ${rows.length - 1} rows previewed, reviewed, saved and undone; original CSV bytes unchanged.`,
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
