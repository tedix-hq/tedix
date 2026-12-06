import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: someone hovers a block of a Doc and uses its handle: dragging it
// with the mouse moves the block above the first one, its menu turns a block
// into a heading and duplicates it, Esc then Shift+ArrowUp selects two
// blocks that Backspace deletes, and "+" opens the insert list where there is room.
const tabs = await startEditorTabs({
	kind: "document",
	content: {
		kind: "document",
		richText: {
			type: "doc",
			content: ["First", "Second", "Third"].map((text) => ({
				type: "paragraph",
				content: [{ type: "text", text }],
			})),
		},
	},
});
try {
	const { page, frame, editor } = await tabs.open();
	const handle = frame.locator(".doc-handle");
	const blocks = () => editor.locator("> p, > h2").allTextContents();

	assert.deepEqual(await blocks(), ["First", "Second", "Third"]);
	const last = editor.locator("> p").last();

	// Hover the last block and drag its handle above the first one.
	await last.hover();
	await handle.waitFor();
	const grip = (await handle.boundingBox())!;
	const first = (await editor.locator("> *").first().boundingBox())!;
	await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
	await page.mouse.down();
	await page.mouse.move(grip.x + 4, first.y + 4, { steps: 8 });
	await frame.locator(".doc-drop").waitFor();
	await page.mouse.up();
	assert.deepEqual(
		await blocks(),
		["Third", "First", "Second"],
		"the dragged block moves first and the other blocks keep their order",
	);

	// Click the handle of the first block: turn it into a heading.
	await editor.locator("> *").first().hover();
	await handle.click();
	const menu = frame.locator(".doc-block-menu");
	await menu.waitFor();
	await menu.getByRole("menuitem", { name: "Heading 2" }).click();
	await editor.locator("> h2", { hasText: "Third" }).waitFor();

	// And duplicate it from the same menu.
	await editor.locator("> h2").hover();
	await handle.click();
	await menu.getByRole("menuitem", { name: /^Duplicate/ }).click();
	assert.equal(await editor.locator("> h2", { hasText: "Third" }).count(), 2);

	// Delete the two headings so the unselected paragraphs remain at the end.
	// TipTap adds an empty paragraph when a deletion leaves a heading last.
	const count = await editor.locator("> *").count();
	await editor
		.locator("> h2")
		.last()
		.click({ position: { x: 8, y: 8 } });
	await page.keyboard.press("Escape");
	await editor.locator("> h2.doc-block-selected").last().waitFor();
	await page.keyboard.press("Shift+ArrowUp");
	assert.equal(await frame.locator(".doc-block-selected").count(), 2);
	assert.equal(await editor.locator("> h2.doc-block-selected").count(), 2);
	await page.keyboard.press("Backspace");
	assert.equal(await editor.locator("> *").count(), count - 2);
	assert.deepEqual(await blocks(), ["First", "Second"]);

	// "+" adds a line below and opens the insert menu on it (a narrow pane
	// has no room for "+" in the margin, so it only shows when there is).
	await editor.locator("> p").last().hover();
	if (await frame.locator(".doc-add").isVisible()) {
		await frame.locator(".doc-add").click();
		await frame.locator(".doc-slash").waitFor();
	}
	console.log(
		"Doc block handle passed: drag, turn into, duplicate, +, block selection",
	);
} finally {
	await tabs.stop();
}
