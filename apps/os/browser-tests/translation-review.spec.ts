import assert from "node:assert/strict";
import type { OsOutputRevision } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { diffOutputContent } from "@tedix/api-contract/utils/output-patch";
import { chromium } from "playwright";
import { buildTranslationReviewStarter } from "../scripts/build-translation-review-starter";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildTranslationReviewStarter();
assert(starter?.files);
const proof = process.env.TEDIX_TRANSLATION_PROOF_DIR;
const server = await startFixtureServer("/", { shared: false });
const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const heading = (text: string) => ({
	...paragraph(text),
	type: "heading",
	attrs: { level: 1 },
});
const table: OsRichTextNode = {
	type: "table",
	content: [
		{
			type: "tableRow",
			content: [{ type: "tableHeader", content: [paragraph("EUR 240")] }],
		},
	],
};
const sourceFirst = "Mila Stern liefert am 12. März.";
const sourceSecond = "Die Rechnung ist nach 14 Tagen fällig.";
const firstEdit = "Mila Stern liefert am 19. März.";
const secondEdit = "Die Rechnung ist nach 30 Tagen fällig.";
const copyFirst = "Mila Stern will deliver on 12 March.";
const copySecond = "The invoice is due in 14 days.";
const manualFirst = "Mila Stern will deliver the proofs on 12 March.";
const manualThird = "Please confirm receipt with Studio Lark.";
const firstUpdate = "Mila Stern will deliver the proofs on 19 March.";
const secondUpdate = "The invoice is due within 30 days.";

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 920 },
				isMobile: width === 375,
				hasTouch: width === 375,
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
				const {
					workspace: { id: workspaceId },
				} = await rpc<{ workspace: { id: string } }>("workspaces/create", {
					name: `Fictional studio ${width}`,
					visibility: "private",
				});
				async function doc(
					slot: string,
					title: string,
					content: OsRichTextNode[],
				) {
					const { output, revision } = await rpc<{
						output: { id: string };
						revision: OsOutputRevision;
					}>("outputs/create", {
						workspaceId,
						title,
						kind: "document",
						content: { kind: "document", richText: { type: "doc", content } },
					});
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
					return revision;
				}
				async function latest(outputId: string) {
					const { currentRevision } = await rpc<{
						currentRevision: OsOutputRevision;
					}>("outputs/get", { outputId });
					return currentRevision;
				}
				async function edit(
					revision: OsOutputRevision,
					updates: Record<number, string>,
				) {
					const content = revision.content;
					assert(content.kind === "document");
					const after = {
						...content,
						richText: {
							...content.richText,
							content: content.richText.content.map((node, index) =>
								index in updates ? paragraph(updates[index]!) : node,
							),
						},
					};
					await rpc("outputs/patch", {
						outputId: revision.outputId,
						expectedWorkspaceId: workspaceId,
						baseRevision: revision.revision,
						patch: diffOutputContent(content, after),
						note: "Fictional edit",
					});
					return latest(revision.outputId);
				}
				const source = await doc(
					"translation_source",
					"Studio Lark · German original",
					[
						heading("Liefervereinbarung"),
						paragraph(sourceFirst),
						table,
						paragraph(sourceSecond),
						paragraph("Bitte bestätigen Sie den Erhalt."),
					],
				);
				const target = await doc(
					"translation_copy",
					"Studio Lark · English copy",
					[
						heading("Delivery agreement"),
						paragraph(copyFirst),
						table,
						paragraph(copySecond),
						paragraph("Please confirm receipt."),
					],
				);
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
				const first = await edit(source, { 1: firstEdit });
				const lastSource = await edit(first, { 3: secondEdit });
				await page.goto(
					`${server.origin}/workspace/${workspaceId}?workpiece=gadget:${gadget.id}&pane=workpiece`,
				);
				const frame = page
					.frameLocator(`iframe[title="${starter.name}"]`)
					.frameLocator("iframe");
				await frame
					.getByRole("spinbutton", { name: "Source version" })
					.fill("1");
				await frame.getByRole("button", { name: "Link this copy" }).click();
				await frame
					.getByRole("heading", { name: "2 passages need review" })
					.waitFor();
				// Saved hand edits use the same doc patch path as ordinary editor saves.
				const editedCopy = await edit(await latest(target.outputId), {
					1: manualFirst,
					4: manualThird,
				});
				await frame.getByRole("button", { name: "Refresh" }).click();
				await frame.getByText(manualFirst, { exact: true }).waitFor();
				const cards = frame.getByRole("article");
				assert.equal(await cards.count(), 2);
				await cards.nth(0).getByText(sourceFirst, { exact: true }).waitFor();
				await cards.nth(0).getByText(firstEdit, { exact: true }).waitFor();
				await cards.nth(1).getByText(sourceSecond, { exact: true }).waitFor();
				await cards.nth(1).getByText(secondEdit, { exact: true }).waitFor();
				assert(
					await frame
						.locator("main")
						.evaluate(
							(element) =>
								document.documentElement.scrollWidth <= innerWidth &&
								element.getBoundingClientRect().right <= innerWidth,
						),
					`Review fits at ${width}px`,
				);
				if (proof)
					await page.screenshot({ path: `${proof}/needs-review-${width}.png` });

				await cards
					.nth(0)
					.getByRole("textbox", { name: "Reviewed translation" })
					.fill(firstUpdate);
				await cards
					.nth(0)
					.getByRole("button", { name: "Save this passage" })
					.click();
				await frame
					.getByRole("heading", { name: "1 passage needs review" })
					.waitFor();
				const afterOne = await latest(target.outputId);
				assert(
					afterOne.content.kind === "document" &&
						editedCopy.content.kind === "document",
				);
				assert.deepEqual(
					afterOne.content.richText.content,
					editedCopy.content.richText.content.map((node, index) =>
						index === 1 ? paragraph(firstUpdate) : node,
					),
				);
				await cards
					.getByRole("textbox", { name: "Reviewed translation" })
					.fill(secondUpdate);
				await cards.getByRole("button", { name: "Save this passage" }).click();
				await frame
					.getByRole("heading", { name: "Translation is current" })
					.waitFor();
				assert.equal(await cards.count(), 0);
				const afterBoth = await latest(target.outputId);
				assert(afterBoth.content.kind === "document");
				assert.deepEqual(
					afterBoth.content.richText.content,
					afterOne.content.richText.content.map((node, index) =>
						index === 3 ? paragraph(secondUpdate) : node,
					),
				);
				assert.equal((await latest(source.outputId)).id, lastSource.id);
				await page.reload();
				await frame
					.getByRole("heading", { name: "Translation is current" })
					.waitFor();
				if (proof)
					await page.screenshot({ path: `${proof}/current-${width}.png` });
				console.log(
					`PASS at ${width}px: exactly two source edits, independent saves, hand edits and table preserved, current after reload.`,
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
