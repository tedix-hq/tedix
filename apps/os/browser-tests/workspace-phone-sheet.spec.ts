import assert from "node:assert/strict";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: someone opens a Sheet in a workspace on a phone. The editor fits
// the pane and keeps its height as it fills the visible area with rows.
const tabs = await startEditorTabs({
	kind: "sheet",
	ready: "td[data-row]",
	phone: { width: 375, height: 812 },
	content: {
		kind: "sheet",
		columns: ["Name", "Amount"],
		rows: [
			["Rent", 1200],
			["Travel", 300],
		],
	} as never,
});
try {
	const { page } = await tabs.open();
	const frameHeight = () =>
		page.evaluate(
			() =>
				document
					.querySelector("[data-canvas-runtime-app] iframe")
					?.getBoundingClientRect().height ?? 0,
		);
	const first = await frameHeight();
	await page.waitForTimeout(2_000);
	const later = await frameHeight();
	assert(first > 200, `the sheet has room on the phone (${first}px)`);
	assert.equal(later, first, "the sheet's frame keeps its height");
	assert(later <= 812, `the sheet fits the phone (${later}px)`);
	console.log("PASS sheet on a phone keeps a steady height");
} finally {
	await tabs.stop();
}
