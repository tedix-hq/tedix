import assert from "node:assert/strict";
import { startDocTabs } from "./doc-editor-tabs";

// Journey: someone types "/" on an empty line of a Doc in the real sandboxed
// editor; the insert list opens under that line and on screen, "/tab" then
// Enter puts a table in place of the typed text, and the caret lands in its
// first cell. Options, filtering, arrows, Escape, clicks and saving the choice
// are owned by the "insert list on /" cases in src/gadgets/doc-client.test.ts.
const tabs = await startDocTabs();
try {
	const { page, frame, editor } = await tabs.open();
	const list = frame.locator(".doc-slash");
	const options = () =>
		list.locator('[role="option"] .doc-mi').allTextContents();

	await editor.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("/");
	await list.waitFor();
	// The list sits under the line that was typed on, inside the page.
	const box = (await list.boundingBox())!;
	const caret = (await editor.locator("p").last().boundingBox())!;
	assert(box.y >= caret.y, "the list opens below the typed line");
	assert(box.x >= 0 && box.x + box.width <= 1280, "the list is on screen");

	await page.keyboard.type("tab");
	await list.locator('[role="option"]').nth(1).waitFor({ state: "detached" });
	assert.deepEqual(await options(), ["Table"]);
	await page.keyboard.press("Enter");
	await list.waitFor({ state: "hidden" });
	await editor.locator("table").waitFor();
	assert.equal(
		await editor.getByText("/tab").count(),
		0,
		"the typed text made way for the table",
	);
	// The caret is in the table: typing fills its first cell.
	await page.keyboard.type("First cell");
	assert.equal(
		await editor.locator("table th").first().textContent(),
		"First cell",
	);
	console.log(
		"Doc insert menu passed: opens under the line, inserts a table, caret in its first cell",
	);
} finally {
	await tabs.stop();
}
