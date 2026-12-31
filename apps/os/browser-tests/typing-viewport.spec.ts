import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { fid } from "../dev/local-fixtures/core";
import { startEditorTabs } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

async function capture(page: Page, name: string) {
	const folder = process.env.TEDIX_TYPING_PROOF_DIR;
	if (folder) await page.screenshot({ path: `${folder}/${name}.png` });
}

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const mode of ["desktop", "resize", "overlay"]) {
			const phone = mode !== "desktop";
			const page = await browser.newPage({
				viewport: phone
					? { width: 375, height: 667 }
					: { width: 1280, height: 800 },
				isMobile: phone,
				hasTouch: phone,
			});
			await page.goto(
				`${server.origin}/work/items/${fid("70", 0xc1)}?tab=activity`,
			);
			const field = page.getByRole("textbox", { name: "Add a comment" });
			const post = page.getByRole("button", { name: "Post comment" });
			const draft = "Keep this checkout comment.";
			await field.click();
			await field.fill(draft);
			if (mode === "overlay") {
				// Safari can shorten only the visual viewport, leaving layout intact.
				await page.evaluate(() => {
					const viewport = window.visualViewport!;
					Object.defineProperty(viewport, "height", { value: 360 });
					viewport.dispatchEvent(new Event("resize"));
				});
			} else if (phone) {
				await page.setViewportSize({ width: 375, height: 360 });
			}
			await page.waitForFunction(
				() => {
					const field = document.activeElement;
					if (!(field instanceof HTMLTextAreaElement)) return false;
					const post = field.form?.querySelector('button[type="submit"]');
					return (
						post &&
						field.getBoundingClientRect().top >= 0 &&
						post.getBoundingClientRect().bottom <= window.visualViewport!.height
					);
				},
				undefined,
				{ timeout: 5_000 },
			);
			if (mode !== "overlay") await capture(page, `comment-${mode}`);
			await page.reload();
			assert.equal(await field.inputValue(), draft);
			assert(await post.isEnabled());
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}

const paragraphs = Array.from({ length: 20 }, (_, index) => ({
	type: "paragraph",
	content: [{ type: "text", text: `Review paragraph ${index + 1}` }],
}));
const tabs = await startEditorTabs({
	kind: "document",
	phone: { width: 375, height: 667 },
	content: {
		kind: "document",
		blocks: [],
		richText: { type: "doc", content: paragraphs },
	},
});
try {
	const { page, editor } = await tabs.open();
	const last = editor.locator("p").last();
	await page.setViewportSize({ width: 1280, height: 800 });
	await last.click();
	await capture(page, "doc-desktop");
	await page.setViewportSize({ width: 375, height: 667 });
	await last.click();
	await last.evaluate((paragraph) => {
		window
			.getSelection()!
			.collapse(paragraph.firstChild!, paragraph.textContent!.length);
		window.scrollBy(0, paragraph.getBoundingClientRect().top - 350);
	});
	await page.setViewportSize({ width: 375, height: 360 });
	const frame = await (await editor.elementHandle())!.ownerFrame();
	assert(frame);
	await frame.waitForFunction(
		() => {
			const selection = window.getSelection();
			const range = selection?.rangeCount && selection.getRangeAt(0);
			if (!range || !document.activeElement?.matches(".tiptap")) return false;
			const caret = range.getBoundingClientRect();
			const toolbar = document
				.querySelector(".doc-top")!
				.getBoundingClientRect();
			return (
				caret.height > 0 &&
				caret.top >= toolbar.bottom &&
				caret.bottom <= innerHeight
			);
		},
		undefined,
		{ timeout: 5_000 },
	);
	// Confirm the caret also fits in the top-level viewport, not merely its iframe.
	const paragraph = await last.boundingBox();
	assert(paragraph && paragraph.y + paragraph.height <= 360);
	const saved = tabs.waitForSave(page, (content) =>
		JSON.stringify(content).includes("Review paragraph 20, draft"),
	);
	await page.keyboard.insertText(", draft");
	await capture(page, "doc-resize");
	// Exercise the hidden-page handler without claiming a native app switch.
	await frame.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => "hidden",
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await saved;
	await page.reload();
	await last.getByText("Review paragraph 20, draft").waitFor();
} finally {
	await tabs.stop();
}
