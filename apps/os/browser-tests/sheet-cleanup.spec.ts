import assert from "node:assert/strict";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const csv = [
	"Full name,Joined,Phone,Email",
	"  Ada   van Rossum  ,2024-02-29,,pair@example.test",
	"Grace Hopper,03/07/2025,   , PAIR@example.test ",
	"Prince,31.12.2025,0,skip@example.test",
	'"Smith, Jo",2025-02-29,555-0134,SKIP@example.test',
	"Lin Chen,04/09/2025,555-0135,",
	"Sam Lee,12/31/2025,555-0136,",
	...Array.from(
		{ length: 294 },
		(_, index) =>
			`First Last-${index},2025-01-20,555-0100,c${index}@example.test`,
	),
].join("\n");

const server = await startFixtureServer();
try {
	const browser = await chromium.launch({ headless: true });
	try {
		for (const width of [1280, 375]) {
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
				const filename = "Customers.csv";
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
				await dialog.getByText("2 duplicate groups across 4 rows").waitFor();
				const box = await dialog.boundingBox();
				assert(box && box.x >= 0 && box.x + box.width <= width);
				assert(
					await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
				);
				assert.equal((await saved()).id, before.id);

				await dialog.getByText("Review dates", { exact: true }).click();
				const ambiguous = dialog.getByLabel("Row 3: 03/07/2025", {
					exact: true,
				});
				assert.deepEqual(await ambiguous.locator("option").allTextContents(), [
					"Leave unresolved",
					"03/07/2025",
					"07/03/2025",
				]);
				await ambiguous.selectOption("07/03/2025");
				await dialog.getByText("Row 5: 2025-02-29 — unreadable").waitFor();
				await dialog
					.getByRole("checkbox", { name: "Mark pair@example.test (rows 2, 3)" })
					.check();
				assert.equal(
					await dialog
						.getByRole("checkbox", {
							name: "Mark skip@example.test (rows 4, 5)",
						})
						.isChecked(),
					false,
				);
				const save = () =>
					page.waitForResponse(
						(response) =>
							response.url().endsWith("/api/rpc/osWorkspaces/outputs/patch") &&
							response.ok(),
					);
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
				const undone = save();
				await frame.getByRole("button", { name: /^Undo/ }).click();
				await undone;
				const restored = await saved();
				assert.equal(restored.revision, after.revision + 1);
				assert.deepEqual(restored.content, before.content);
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
					`Sheet cleanup at ${width}px: 300 rows previewed, reviewed, saved and undone; original CSV bytes unchanged.`,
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
