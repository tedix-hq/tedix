import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: an admin on a phone opens the supported Work > Decisions link (/work?tab=needs-you&type=decisions) and sees a decision card, not "Tedix couldn't load this view"; every read the Deck depends on succeeds against the real fixture API.
const DECK_READS = new Set([
	"/api/rpc/workInteractions/listInbox",
	"/api/rpc/workApprovals/listInbox",
	"/api/rpc/tediApprovals/list",
	"/api/rpc/learningFeedback/model",
	"/api/rpc/learningFeedback/listInteractions",
]);
const server = await startFixtureServer("/work?tab=needs-you&type=decisions");
const browser = await chromium.launch({ headless: true });
try {
	const width = 375;
	const page = await browser.newPage({ viewport: { width, height: 800 } });
	try {
		await page.route("**/api/rpc/userSettings/getContext", async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			body.json.authority.role = "admin";
			await route.fulfill({ response, json: body });
		});
		const reads = new Set<string>();
		const failedReads: string[] = [];
		page.on("response", (response) => {
			const path = new URL(response.url()).pathname;
			if (!DECK_READS.has(path)) return;
			reads.add(path);
			if (response.status() >= 400)
				failedReads.push(`${response.status()} ${path}`);
		});
		await page.goto(`${server.origin}/work?tab=needs-you&type=decisions`);
		await page.locator(".fd-deck-current .fd-card").waitFor();
		await page.waitForLoadState("networkidle");
		assert.deepEqual(failedReads, [], `Deck reads failed at ${width}px`);
		assert.deepEqual(
			[...reads].sort(),
			[...DECK_READS].sort(),
			`Deck reads at ${width}px`,
		);
		assert.equal(
			await page.getByText("Tedix couldn't load this view.").count(),
			0,
			`load failure notice at ${width}px`,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`horizontal overflow at ${width}px`,
		);
	} finally {
		await page.unrouteAll({ behavior: "wait" });
		await page.close();
	}
	console.log("Admin Deck route loads its decisions on a phone.");

	const desktop = await browser.newPage({
		viewport: { width: 1440, height: 900 },
		reducedMotion: "reduce",
	});
	await desktop.goto(`${server.origin}/work?tab=needs-you&type=decisions`);
	const title = desktop.locator('.fd-deck-current [data-slot="card-title"]');
	const progress = desktop.locator("[data-deck-progress] p");
	await title.waitFor();
	const readDeck = async () => ({
		card: await title.innerText(),
		count: await progress.innerText(),
	});
	const beforeSearch = await readDeck();
	const context = desktop.locator("[data-decision-context]");
	assert.equal(
		await context.isVisible(),
		false,
		"Decision context starts closed",
	);

	await desktop.keyboard.press("ControlOrMeta+k");
	const search = desktop.getByRole("dialog", { name: "Quick search" });
	const input = search.getByRole("combobox");
	await input.pressSequentially("Office");
	assert.equal(await input.inputValue(), "Office");
	assert.deepEqual(await readDeck(), beforeSearch);

	// A non-editable part of an open dialog also owns its keystrokes.
	await search.focus();
	await desktop.keyboard.press("i");
	const screenshot = process.env.TEDIX_DECISIONS_SCREENSHOT;
	if (screenshot) await desktop.screenshot({ path: screenshot });
	assert.equal(
		await context.isVisible(),
		false,
		"Quick search leaves context closed",
	);
	await desktop.keyboard.press("Escape");
	await search.waitFor({ state: "hidden" });
	assert.deepEqual(await readDeck(), beforeSearch);
	await desktop.keyboard.press("i");
	await context.waitFor();
	console.log("Quick search preserves the decision card and count.");
} finally {
	await browser.close();
	await server.stop();
}
