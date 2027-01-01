import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildLetterDraftsStarter } from "../scripts/build-letter-drafts-starter";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildLetterDraftsStarter();
assert(starter?.files);
const proof = process.env.TEDIX_LETTER_PROOF_DIR;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				isMobile: width === 375,
				hasTouch: width === 375,
				acceptDownloads: true,
			});
			try {
				await routeSandboxProxy(page);
				async function rpc<T>(method: string, json: object): Promise<T> {
					const response = await page.request.post(
						`${server.origin}/api/rpc/osWorkspaces/${method}`,
						{ data: { json } },
					);
					assert(response.ok(), `${method}: ${await response.text()}`);
					return (await response.json()).json;
				}
				const { workspace } = await rpc<{ workspace: { id: string } }>(
					"workspaces/create",
					{ name: `Fictional letters ${width}`, visibility: "private" },
				);
				const workspaceId = workspace.id;
				const missingRows = new Set([5, 12]);
				const rows = Array.from({ length: 15 }, (_, index) => {
					const row = index + 2;
					return [
						`Fictional recipient ${row}`,
						missingRows.has(row) ? " " : `${row} Example Lane`,
					];
				});
				const columns = [{ label: "A" }, { label: "B" }];
				const workbook = {
					activeSheetId: "notes",
					sheets: [
						{ id: "notes", name: "Notes", columns, rows: [] },
						{
							id: "letters",
							name: "Recipients",
							columns,
							rows: [["Recipient", "Street"], ...rows].map((row) =>
								row.map((value) => ({ input: value, value })),
							),
						},
					],
				};
				const template = {
					kind: "document",
					blocks: [
						{ type: "paragraph", text: "{{Name}}\n{{Address|lines}}" },
						{ type: "paragraph", text: "Thank you for helping." },
					],
					richText: {
						type: "doc",
						content: [
							{
								type: "paragraph",
								content: [
									{ type: "text", text: "{{Na", marks: [{ type: "bold" }] },
									{ type: "text", text: "me}}" },
									{ type: "hardBreak" },
									{ type: "text", text: "{{Address|lines}}" },
								],
							},
							{
								type: "paragraph",
								content: [{ type: "text", text: "Thank you for helping." }],
							},
						],
					},
				};
				const outputs = [];
				for (const [slot, title, content] of [
					["letter_template", "Saved thank-you template", template],
					[
						"letter_source",
						"Fictional recipients",
						{ kind: "sheet", columns: ["A", "B"], rows: [], workbook },
					],
				] as const) {
					const { output } = await rpc<{ output: { id: string } }>(
						"outputs/create",
						{ workspaceId, title, kind: content.kind, content },
					);
					outputs.push(output.id);
					await rpc("resources/create", {
						workspaceId,
						slot,
						selection: {
							providerId: "tedix",
							resourceType: "output",
							providerResourceId: output.id,
							connectionScope: "tenant",
							name: title,
							metadata: {},
						},
					});
				}
				const { gadget } = await rpc<{ gadget: { id: string } }>(
					"gadgets/create",
					{ workspaceId, name: starter.name },
				);
				await rpc("gadgets/revise", {
					workspaceId,
					gadgetId: gadget.id,
					manifest: starter.manifest,
					files: starter.files,
				});
				const writes: string[] = [];
				page.on("request", (request) => {
					const path = new URL(request.url()).pathname;
					if (
						/\/(send|sendNotice|revise|patchOutput|replaceOutput)$/.test(path)
					)
						writes.push(path);
				});

				await page.goto(
					`${server.origin}/workspace/${workspaceId}?workpiece=gadget:${gadget.id}&pane=workpiece`,
				);
				const frame = page
					.frameLocator(`iframe[title="${starter.name}"]`)
					.frameLocator("iframe");
				await frame
					.getByRole("combobox", { name: "Sheet" })
					.selectOption({ label: "Recipients" });
				await frame.getByLabel("Row 1 contains column headings").check();
				await frame
					.getByRole("combobox", { name: "Name", exact: true })
					.selectOption({ label: "1 · Recipient" });
				await frame
					.getByRole("combobox", { name: "Address", exact: true })
					.selectOption({ label: "2 · Street" });
				await frame.getByRole("button", { name: "Preview letters" }).click();
				await frame
					.getByText("15 drafts · 2 missing address · 0 reviewed and complete")
					.waitFor();
				const list = frame.getByRole("list", { name: "Drafts" });
				assert.equal(await list.getByRole("button").count(), 15);
				assert.equal(
					await list.getByText("Missing address", { exact: true }).count(),
					2,
				);
				assert(
					await frame
						.getByRole("button", { name: "Download 0 reviewed letters" })
						.isDisabled(),
				);
				const preview = frame.getByLabel("Letter preview");
				const mark = frame.getByRole("button", { name: "Mark reviewed" });
				for (let row = 2; row <= 16; row++) {
					await list
						.getByRole("button", { name: new RegExp(`^Row ${row} `) })
						.click();
					assert.match(
						await preview.innerText(),
						new RegExp(`Fictional recipient ${row}\\n`),
					);
					if (missingRows.has(row)) {
						assert(await mark.isDisabled());
						continue;
					}
					await mark.click();
				}

				await list.getByRole("button", { name: "Row 2 Reviewed" }).click();
				await frame
					.getByRole("textbox", { name: "Name" })
					.fill("Fictional recipient 2 (corrected)");
				assert.match(
					await preview.innerText(),
					/Fictional recipient 2 \(corrected\)\n2 Example Lane/,
				);
				await frame
					.getByRole("button", { name: "Download 12 reviewed letters" })
					.waitFor();
				await mark.click();
				await frame
					.getByText("15 drafts · 2 missing address · 13 reviewed and complete")
					.waitFor();
				assert(
					await frame
						.locator("main")
						.evaluate(
							(main) =>
								main.scrollWidth <= document.documentElement.clientWidth,
						),
				);
				if (proof) {
					await page.screenshot({ path: `${proof}/letter-edit-${width}.png` });
					await frame.locator("h1").scrollIntoViewIfNeeded();
					await page.screenshot({ path: `${proof}/letter-batch-${width}.png` });
				}

				const downloaded = page.waitForEvent("download");
				await frame
					.getByRole("button", { name: "Download 13 reviewed letters" })
					.click();
				const file = await downloaded;
				assert.equal(file.suggestedFilename(), "reviewed-letters.txt");
				const text = await Bun.file((await file.path())!).text();
				const expected = rows
					.flatMap(([name, address], index) => {
						const row = index + 2;
						if (missingRows.has(row)) return [];
						const recipient = row === 2 ? `${name} (corrected)` : name;
						return [
							`=== Row ${row} ===\n\n${recipient}\n${address}\n\nThank you for helping.`,
						];
					})
					.join("\n\n");
				assert.equal(text, expected);
				assert.deepEqual(writes, []);
				for (const outputId of outputs) {
					const { currentRevision } = await rpc<{
						currentRevision: { revision: number };
					}>("outputs/get", { outputId });
					assert.equal(currentRevision.revision, 1);
				}
				console.log(
					`PASS ${width}px: 15 numbered drafts, 2 missing addresses, 1 hand correction, exactly 13 reviewed letters downloaded, no writes.`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
