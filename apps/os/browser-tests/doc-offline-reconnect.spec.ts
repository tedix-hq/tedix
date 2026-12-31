import assert from "node:assert/strict";
import type { Page, Route } from "playwright";
import { startEditorTabs } from "./doc-editor-tabs";

// Journey: one person types in a Doc while their connection is gone, another
// types in a second tab meanwhile. When the connection (and then a struggling
// server) recovers with both tabs still open, the saved file holds both
// people's words, both tabs show them, and a tab says "Saved" only while the
// file holds that tab's words. Run at desktop and phone width.
const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const tabs = await startEditorTabs({
	kind: "document",
	content: {
		kind: "document",
		blocks: [],
		richText: {
			type: "doc",
			content: [paragraph("Heading"), paragraph("Intro")],
		},
	},
});
const api = "**/api/rpc/osWorkspaces/outputs/**";
try {
	const a = await tabs.open();
	const b = await tabs.open();
	type Tab = typeof a;
	const statusOf = (tab: Tab) =>
		tab.frame.locator(".editor-save-status").textContent({ timeout: 2_000 });
	const textOf = (tab: Tab) =>
		tab.editor.evaluate((node) => node.textContent ?? "");
	const type = async (tab: Tab, text: string) => {
		await tab.editor.locator("p").last().click();
		await tab.page.keyboard.press("End");
		await tab.page.keyboard.type(text, { delay: 40 });
	};
	const storedText = async () =>
		(await tabs.saved()).content.richText.content
			.map((node: { content?: { text: string }[] }) =>
				(node.content ?? []).map((part) => part.text).join(""),
			)
			.join("");
	const violations: string[] = [];
	const watch = async (tab: Tab, name: string, mine: string) => {
		for (;;) {
			// What the tab shows, then its status, then the file, then the text
			// again: the file is read after the status, so an unchanged text
			// with "Saved" must already be in it.
			const before = await textOf(tab).catch(() => "");
			const status = await statusOf(tab).catch(() => null);
			const file = await storedText().catch(() => "");
			const after = await textOf(tab).catch(() => "");
			if (
				status === "Saved" &&
				before === after &&
				before.includes(mine) &&
				!file.includes(mine)
			)
				violations.push(`${name} said Saved; file held "${file}"`);
			await tab.page.waitForTimeout(50);
		}
	};

	let round = 0;
	for (const [width, away, failures] of [
		[1440, 15_000, 0],
		[375, 15_000, 0],
		[1440, 5_000, 6],
		[375, 5_000, 6],
	] as const) {
		round++;
		for (const tab of [a, b])
			await tab.page.setViewportSize({ width, height: 800 });
		const mineA = ` alpha${round}`;
		const mineB = ` bravo${round}`;
		let watching = true;
		for (const [tab, name, mine] of [
			[a, "A", mineA],
			[b, "B", mineB],
		] as const)
			void watch(tab, name, mine).catch(() => undefined);
		await a.page.route(api, (route) => route.abort("connectionfailed"));
		await Promise.all([type(a, mineA), type(b, mineB)]);
		await a.page.waitForTimeout(away);
		assert.notEqual(
			await statusOf(a),
			"Saved",
			`${width}px: A said Saved while offline with unsaved words`,
		);
		// The connection returns, with a server that refuses some calls.
		let refuse = failures;
		await a.page.unroute(api);
		if (failures)
			for (const tab of [a, b])
				await tab.page.route(api, async (route: Route) => {
					if (refuse > 0 && Math.random() < 0.5) {
						refuse--;
						return route.fulfill({ status: 503, body: "unavailable" });
					}
					await route.fallback();
				});
		const deadline = Date.now() + 60_000;
		for (;;) {
			const [file, shownA, shownB, statusA, statusB] = await Promise.all([
				storedText(),
				textOf(a),
				textOf(b),
				statusOf(a),
				statusOf(b),
			]);
			const both = (text: string) =>
				text.includes(mineA.trim()) && text.includes(mineB.trim());
			if (
				both(file) &&
				both(shownA) &&
				both(shownB) &&
				statusA === "Saved" &&
				statusB === "Saved"
			)
				break;
			if (Date.now() > deadline) {
				const view = (tab: Tab) =>
					tab.frame.locator("body").evaluate((body) => ({
						text: (body as HTMLElement).innerText.slice(0, 300),
						pageHidden: !!document
							.querySelector(".tiptap")
							?.closest("[hidden]"),
						statusHidden: document.querySelector<HTMLElement>(
							".editor-save-status",
						)?.hidden,
					}));
				console.log("A", JSON.stringify(await view(a)));
				console.log("B", JSON.stringify(await view(b)));
				await b.page.screenshot({
					path: `/private/var/folders/4b/bb4zb5pj6h19nx8wkxljc1p80000gn/T/opencode/b-${width}.png`,
				});
				assert.fail(
					`${width}px round ${round}: after recovery file="${file}" A="${shownA}" (${statusA}) B="${shownB}" (${statusB})`,
				);
			}
			await a.page.waitForTimeout(250);
		}
		await a.page.waitForTimeout(1_000);
		const [file, shownA, shownB] = await Promise.all([
			storedText(),
			textOf(a),
			textOf(b),
		]);
		assert.equal(shownA, file, `${width}px: A shows what the file holds`);
		assert.equal(shownB, file, `${width}px: B shows what the file holds`);
		watching = false;
		void watching;
		await a.page.unroute(api).catch(() => undefined);
		await b.page.unroute(api).catch(() => undefined);
	}
	assert.deepEqual(violations, [], "Saved was shown before the file had it");
	console.log("doc-offline-reconnect: ok");
} finally {
	await tabs.stop();
}
