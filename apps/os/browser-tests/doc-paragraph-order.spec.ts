import assert from "node:assert/strict";
import { chromium } from "playwright";
import { OUTPUT_DOCUMENT } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const original =
	"This is sample data. Every name, amount and source is fictional.";
const opportunities =
	"20 opportunities a day across six subreddits, with short English reply drafts. Maya reviews usefulness and tone; the demo publishes no comments.";
const patchPath = "/api/rpc/osWorkspaces/outputs/patch";
const browser = await chromium.launch();
try {
	for (const width of [1280, 375]) {
		const revised =
			width === 375
				? "This is sample data. Every name and price is fictional."
				: "This is sample data. The names and prices are fictional.";
		const server = await startFixtureServer("/", { shared: false });
		try {
			const page = await browser.newPage({
				viewport: { width, height: width === 375 ? 667 : 800 },
				hasTouch: width === 375,
				isMobile: width === 375,
			});
			try {
				await page.goto(server.origin);
				const sample = page
					.getByText("Maya’s Reddit review", { exact: true })
					.filter({ visible: true })
					.first();
				if (width === 375) await sample.tap();
				else await sample.click();
				const frame = page
					.frameLocator("iframe")
					.first()
					.frameLocator("iframe");
				const editor = frame.locator(".tiptap");
				const paragraphs = editor.locator(":scope > p");
				await editor.getByText(original, { exact: true }).waitFor();
				assert.deepEqual(await paragraphs.allTextContents(), [
					opportunities,
					original,
				]);

				const disclaimer = editor.getByText(original, { exact: true });
				if (width === 375) await disclaimer.tap();
				else await disclaimer.click();
				await page.keyboard.press("Meta+ArrowDown");
				await page.keyboard.press("Alt+Shift+ArrowUp");
				assert.deepEqual(
					await paragraphs.allTextContents(),
					[opportunities, original],
					`${width}px after the text-selection shortcut, before saving`,
				);
				// Start the replacement at the paragraph boundary at either width,
				// regardless of where the browser left its native selection.
				await disclaimer.evaluate((element) =>
					getSelection()!.collapse(element.firstChild!, 0),
				);
				const releaseSave = Promise.withResolvers<void>();
				await page.route(`**${patchPath}`, async (route) => {
					await releaseSave.promise;
					await route.continue();
				});
				try {
					for (let index = 0; index < original.length; index++)
						await page.keyboard.press("Shift+ArrowRight");
					assert.equal(
						await editor.evaluate(() => getSelection()?.toString()),
						original,
					);
					const saved = page.waitForResponse((response) =>
						response.url().endsWith(patchPath),
					);
					void saved.catch(() => {});
					await page.keyboard.insertText(revised);
					assert.deepEqual(
						await paragraphs.allTextContents(),
						[opportunities, revised],
						`${width}px before saving`,
					);
					releaseSave.resolve();
					const response = await saved;
					assert(response.ok(), await response.text());
				} finally {
					releaseSave.resolve();
				}
				await frame.getByText("Saved", { exact: true }).waitFor();
				assert.deepEqual(
					await paragraphs.allTextContents(),
					[opportunities, revised],
					`${width}px after saving`,
				);

				const stored = await page.request.post(
					`${server.origin}/api/rpc/osWorkspaces/outputs/get`,
					{
						data: { json: { outputId: OUTPUT_DOCUMENT } },
					},
				);
				assert(stored.ok(), await stored.text());
				const {
					json: { currentRevision },
				} = await stored.json();
				assert.deepEqual(
					currentRevision.content.blocks
						.filter((block: { type: string }) => block.type === "paragraph")
						.map((block: { text: string }) => block.text),
					[opportunities, revised],
					`${width}px in the stored revision`,
				);

				await page.reload();
				await editor.getByText(revised, { exact: true }).waitFor();
				assert.deepEqual(
					await paragraphs.allTextContents(),
					[opportunities, revised],
					`${width}px after reopening`,
				);
				const revisedParagraph = editor.getByText(revised, { exact: true });
				if (width === 375) await revisedParagraph.tap();
				else await revisedParagraph.click();
				await page.keyboard.press("Escape");
				await page.keyboard.press("Alt+Shift+ArrowUp");
				assert.deepEqual(
					await paragraphs.allTextContents(),
					[revised, opportunities],
					`${width}px after deliberately moving the selected block`,
				);
				console.log(
					`PASS at ${width}px: text selection and saving preserve paragraph order through reopening; the shortcut still moves an explicitly selected block`,
				);
			} finally {
				await page.close();
			}
		} finally {
			await server.stop();
		}
	}
} finally {
	await browser.close();
}
