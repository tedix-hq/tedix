import assert from "node:assert/strict";
import type { Page } from "playwright";
import { installFixtureEditor, startEditorTabs } from "./doc-editor-tabs";

const original = "Delivery";
const content = {
	kind: "document",
	blocks: [],
	richText: {
		type: "doc",
		content: [
			{ type: "paragraph", content: [{ type: "text", text: original }] },
		],
	},
};
const patch = "**/api/rpc/osWorkspaces/outputs/patch";

async function holdSave(page: Page) {
	const requested = page.waitForRequest(
		(request) => request.url().endsWith("/osWorkspaces/outputs/patch"),
		{ timeout: 20_000 },
	);
	void requested.catch(() => {});
	const release = Promise.withResolvers<void>();
	await page.route(patch, async (route) => {
		await release.promise;
		await route.fallback();
	});
	return { requested, release: release.resolve };
}

for (const width of [1440, 375]) {
	const tabs = await startEditorTabs({
		kind: "document",
		content,
		desktopWidth: width,
		...(width === 375 && { phone: { width, height: 800 } }),
	});
	try {
		for (const first of [0, 1]) {
			const outputId =
				first === 0
					? tabs.outputId
					: (await tabs.createOutput("document", "Delivery", content)).output
							.id;
			if (first !== 0)
				await installFixtureEditor(
					tabs.rpc,
					tabs.workspaceId,
					outputId,
					"document",
				);
			const target = { id: outputId, ready: ".tiptap" };
			const supplier = await tabs.open(undefined, target);
			const warehouse = await tabs.open(
				(page) =>
					page.setExtraHTTPHeaders({ "x-tedix-sample-person": "demo-alex" }),
				target,
			);
			const editors = [supplier, warehouse];
			const identities = await Promise.all(
				editors.map(({ page }) =>
					page.evaluate(async () => {
						const response = await fetch("/api/rpc/userProfile/getMine", {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ json: {} }),
						});
						return (await response.json()).json.id;
					}),
				),
			);
			assert.deepEqual(identities, ["dev-operator", "demo-alex"]);
			const words = ["supplier", "warehouse"];
			const other = 1 - first;
			const merged = `${original} ${words[first]} ${words[other]}`;
			let revision = (await tabs.saved(outputId)).revision;
			const verify = async (text: string) => {
				for (const tab of editors) {
					await tab.editor
						.getByText(text, { exact: true })
						.waitFor({ timeout: 10_000 });
					await tab.frame
						.getByText("Saved", { exact: true })
						.waitFor({ timeout: 10_000 });
					assert.deepEqual(
						await tab.editor.locator(":scope > p").allTextContents(),
						[text],
					);
				}
				const stored = await tabs.saved(outputId);
				assert(
					stored.revision > revision,
					`Expected a new saved revision for "${text}"`,
				);
				revision = stored.revision;
				const paragraphs = stored.content.richText.content;
				assert.equal(paragraphs.length, 1);
				assert.equal(paragraphs[0].type, "paragraph");
				assert.equal(
					paragraphs[0].content
						.map((part: { text: string }) => part.text)
						.join(""),
					text,
				);
				assert.deepEqual(
					stored.content.blocks.map((block: { text: string }) => block.text),
					[text],
				);
			};
			const saves = await Promise.all(
				editors.map(({ page }) => holdSave(page)),
			);
			try {
				await Promise.all(
					editors.map(async (tab, index) => {
						await tab.editor.locator("p").click();
						await tab.editor
							.locator("p")
							.evaluate((paragraph) =>
								getSelection()!.collapse(
									paragraph.firstChild!,
									paragraph.textContent?.length ?? 0,
								),
							);
						await tab.page.keyboard.insertText(` ${words[index]}`);
					}),
				);
				const requests = await Promise.all(saves.map((save) => save.requested));
				assert.deepEqual(
					requests.map((request) => request.postDataJSON().json.baseRevision),
					[revision, revision],
				);
				const firstSaved = editors[first]!.page.waitForResponse((response) =>
					response.url().endsWith("/osWorkspaces/outputs/patch"),
				);
				saves[first]!.release();
				assert((await firstSaved).ok(), "First editor's save failed");
			} finally {
				for (const save of saves) save.release();
			}
			try {
				await verify(merged);
				for (const index of [other, first]) {
					const tab = editors[index]!;
					await tab.page.bringToFront();
					const press = (action: "Undo" | "Redo") => {
						const button = tab.frame.getByRole("button", {
							name: new RegExp(`^${action} `),
						});
						return width === 375 ? button.tap() : button.click();
					};
					await press("Undo");
					assert.equal(
						await tab.editor.textContent(),
						`${original} ${words[1 - index]}`,
					);
					await verify(`${original} ${words[1 - index]}`);
					await press("Redo");
					assert.equal(await tab.editor.textContent(), merged);
					await verify(merged);
				}
			} catch (error) {
				const screens = await Promise.all(
					editors.map(({ editor }) => editor.textContent()),
				);
				const stored = await tabs.saved(outputId);
				throw new Error(
					`${width}px, ${merged}: screens=${JSON.stringify(screens)}, saved revision ${stored.revision}=${JSON.stringify(stored.content.blocks)}`,
					{ cause: error },
				);
			}
			console.log(
				`PASS ${width}px: ${merged}; personal Undo and Redo on both screens and in saved revisions`,
			);
			await Promise.all(editors.map(({ page }) => page.close()));
		}
	} finally {
		await tabs.stop();
	}
}
