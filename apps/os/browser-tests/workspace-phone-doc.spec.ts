import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: someone edits a Doc in a workspace on a phone: the editor fills
// the open pane, the file's tab keeps Close reachable with no scroll arrow
// over it, every formatting control and
// More action is at least 44px, More opens inside the screen, and typing does
// not widen the page. That typing saves is owned by
// editor-changed-only-saves.spec.ts.
const phone = { width: 390, height: 812 };
const tabs = await startEditorTabs({
	kind: "document",
	phone,
});
try {
	const { page, frame, editor } = await tabs.open();

	await page
		.locator(".canvas-workspace-header")
		.getByRole("button", { name: "Share", exact: true })
		.click();
	const share = page.getByRole("dialog");
	await share.getByRole("button", { name: "This doc", exact: true }).click();
	await share.getByText(/^A link to this doc alone/).waitFor();
	await share
		.getByRole("radio", { name: /^People in \S/, checked: true })
		.waitFor();
	await page.keyboard.press("Escape");
	await share.waitFor({ state: "hidden" });

	assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth),
		phone.width,
		"the page is exactly as wide as the phone",
	);

	// One open file: its tab fits, so nothing offers to scroll the tabs and a
	// tap on Close reaches Close. The tab row settles after the title loads.
	const openTabs = page.getByRole("tablist", { name: "Open workpieces" });
	const closeName = `Close ${await openTabs.getByRole("tab").getAttribute("aria-label")}`;
	const close = openTabs.getByRole("button", { name: closeName, exact: true });
	await close.waitFor();
	assert.equal(await openTabs.getByRole("tab").count(), 1);
	assert.equal(
		await page.getByRole("button", { name: /^Scroll Open workpieces/ }).count(),
		0,
		"one tab that fits has no scroll arrows",
	);
	const closeBox = await close.boundingBox();
	assert(closeBox, "the tab's Close is on screen");
	assert(
		closeBox.width >= 44 && closeBox.height >= 44,
		"the tab's Close is thumb-sized",
	);
	assert.equal(
		await page.evaluate(
			([x, y]) =>
				document
					.elementFromPoint(x!, y!)
					?.closest("button")
					?.getAttribute("aria-label") ?? "",
			[closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2],
		),
		closeName,
		"a tap on the tab's Close reaches it",
	);

	// The stage reaches both workspace bars, and the editor takes the space
	// below the open file's tab row.
	const workspaceBar = await page
		.locator(".canvas-workspace-header")
		.boundingBox();
	const fileBar = await page.locator(".canvas-workpiece-bar").boundingBox();
	const switcher = await page.locator(".canvas-pane-switcher").boundingBox();
	const stage = await page.locator(".canvas-stage").boundingBox();
	const editorFrame = await page
		.locator("[data-canvas-runtime-app] iframe")
		.boundingBox();
	assert(workspaceBar && fileBar && switcher && stage && editorFrame);
	assert.equal(stage.y + stage.height, switcher.y, "the stage fills the pane");
	assert.equal(fileBar.y, workspaceBar.y + workspaceBar.height);
	assert.equal(editorFrame.y, fileBar.y + fileBar.height);
	assert.equal(
		editorFrame.y + editorFrame.height,
		switcher.y,
		"the editor reaches the pane switcher",
	);

	const body = frame.locator("body");
	assert.deepEqual(
		await body.evaluate(() => [
			window.innerWidth,
			document.documentElement.scrollWidth,
		]),
		[phone.width, phone.width],
		"the editor is exactly as wide as the phone",
	);
	const toolbar = frame.getByRole("toolbar", { name: "Document formatting" });
	for (const control of await toolbar.locator("button, select").all()) {
		if (!(await control.isVisible())) continue;
		const box = await control.boundingBox();
		assert(
			box && box.height >= 44 && box.width >= 44,
			`toolbar control ${await control.getAttribute("aria-label")} is at least 44px`,
		);
	}

	// More opens inside the screen with thumb-sized actions.
	await toolbar.locator(".doc-more").click();
	const menu = frame.getByRole("menu", { name: "More" });
	await menu.waitFor();
	await menu.evaluate((node) =>
		Promise.all(node.getAnimations().map((animation) => animation.finished)),
	);
	const menuBox = await menu.boundingBox();
	assert(menuBox, "the More menu is on screen");
	assert(
		menuBox.x >= 0 && menuBox.x + menuBox.width <= phone.width,
		"the More menu is inside the screen",
	);
	for (const action of await menu.locator("button").all()) {
		if (!(await action.isVisible())) continue;
		const box = await action.boundingBox();
		assert(box && box.height >= 44, "every More action is at least 44px tall");
	}
	await toolbar.locator(".doc-more").click();
	await menu.waitFor({ state: "hidden" });

	// Typing keeps the page as wide as the phone.
	await editor.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Written on a phone");
	await editor.getByText("Written on a phone").waitFor();
	assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth),
		phone.width,
		"the page is still exactly as wide as the phone after typing",
	);

	console.log(
		"PASS a document on a phone: reachable Close, 44px controls, no sideways growth while typing",
	);
} finally {
	await tabs.stop();
}
