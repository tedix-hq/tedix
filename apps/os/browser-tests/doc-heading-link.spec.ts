import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const target = {
	...paragraph("Decision"),
	type: "heading",
	attrs: { level: 2 },
};
const above = Array.from({ length: 45 }, (_, index) =>
	paragraph(`Note ${index}`),
);
const tabs = await startEditorTabs({
	kind: "document",
	content: {
		kind: "document",
		blocks: [],
		richText: { type: "doc", content: [target, ...above, target, ...above] },
	},
});
try {
	const { page, frame, editor } = await tabs.open();
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await editor.getByRole("heading", { name: "Decision" }).last().hover();
	await frame.locator(".doc-handle").click();
	await frame.getByRole("menuitem", { name: "Copy link" }).click();
	await frame.getByText("Heading link copied.").waitFor();
	const link = await page.evaluate(() => navigator.clipboard.readText());
	const id = new URL(link).searchParams.get("heading");
	assert(id);
	const saved = await tabs.saved();
	const nodes = saved.content.richText.content;
	const originalIndex = above.length + 1;
	assert.equal(nodes[originalIndex].attrs.headingId, id);
	const moved = {
		...nodes[originalIndex],
		content: paragraph("Decision updated").content,
	};
	await tabs.writeAsAgent({
		kind: "document",
		ops: [
			{
				op: "splice",
				path: ["richText", "content"],
				hunks: [
					{ at: 1, remove: 0, insert: [paragraph("New introduction")] },
					{ at: originalIndex, remove: 1, insert: [] },
					{ at: nodes.length, remove: 0, insert: [moved] },
				],
			},
		],
	});
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 800 });
		await page.goto(link);
		const heading = page.getByRole("heading", { name: "Decision updated" });
		await heading.waitFor();
		await page.waitForFunction((id) => {
			const box = document
				.querySelector(`[data-heading-id="${id}"]`)
				?.getBoundingClientRect();
			return box && box.top >= 0 && box.bottom <= innerHeight;
		}, id);
	}
	await tabs.writeAsAgent({
		kind: "document",
		ops: [
			{
				op: "splice",
				path: ["richText", "content"],
				hunks: [{ at: nodes.length, remove: 1, insert: [] }],
			},
		],
	});
	await page.reload();
	await page.getByText("This heading is no longer in the document.").waitFor();
} finally {
	await tabs.stop();
}
