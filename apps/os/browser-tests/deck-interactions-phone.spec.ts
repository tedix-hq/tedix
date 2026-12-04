import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { openExamples } from "./deck-controls";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a phone works through the Deck's practice cards one at a time with keys, the "⋯" menu and a swipe (confirm, shortcuts, Why this, a rejection reason, delegate, skip) and reaches an "All clear" end that names the unsaved practice choices instead of wrapping around.
const server = await startFixtureServer("/browser-tests/deck.html");
const { origin } = server;
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({
		viewport: { width: 390, height: 844 },
	});
	await page.goto(`${origin}/browser-tests/deck.html`);
	await openExamples(page);
	const card = page.getByRole("region", {
		name: "Send Morgan the revised delivery date?",
	});
	await card.waitFor();
	assert.equal(
		await page
			.locator('[data-workspace-app-entry="decision-deck"] .fd-decision')
			.count(),
		1,
		"one card at a time",
	);
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		"the Deck has no horizontal overflow on a phone",
	);
	// y asks to confirm a protected card; Go back leaves it undecided.
	await card.focus();
	await page.keyboard.press("y");
	await page.getByRole("alertdialog").waitFor();
	await page.getByRole("button", { name: "Go back", exact: true }).click();
	// ? opens the shortcut list.
	await card.focus();
	await page.keyboard.press("?");
	await page
		.getByRole("heading", { name: "Keyboard shortcuts", exact: true })
		.waitFor();
	await page.keyboard.press("Escape");
	// Phones keep Why this in the action row's "⋯" menu.
	await card.getByRole("button", { name: "More actions" }).click();
	await page.getByRole("menuitem", { name: "Why am I seeing this" }).click();
	await page
		.getByText("Prefer a bounded next step with evidence", { exact: false })
		.waitFor();
	await page.keyboard.press("Escape");
	// A left swipe rejects and asks why.
	await card.evaluate((element) => {
		element.dispatchEvent(
			new TouchEvent("touchstart", {
				bubbles: true,
				touches: [
					new Touch({
						identifier: 1,
						target: element,
						clientX: 300,
						clientY: 200,
					}),
				],
			}),
		);
		element.dispatchEvent(
			new TouchEvent("touchend", {
				bubbles: true,
				changedTouches: [
					new Touch({
						identifier: 1,
						target: element,
						clientX: 90,
						clientY: 205,
					}),
				],
			}),
		);
	});
	await page.getByRole("button", { name: "wrong tone", exact: true }).click();
	// d delegates the next card.
	const supplier = page.getByRole("region", {
		name: "File this request under Supplier review?",
	});
	await supplier.waitFor();
	await supplier.focus();
	await page.keyboard.press("d");
	await page
		.getByRole("region", {
			name: "Which outcome matters most for this project?",
		})
		.waitFor();
	// j skips the rest; the Deck ends instead of wrapping.
	for (let i = 0; i < 4; i++) {
		await page
			.locator('[data-workspace-app-entry="decision-deck"] section')
			.focus();
		await page.keyboard.press("j");
	}
	await page.getByText("All clear", { exact: false }).waitFor();
	assert.equal(
		await page
			.locator('[data-workspace-app-entry="decision-deck"] .fd-decision')
			.count(),
		0,
		"the deck ends instead of wrapping",
	);
	assert(
		await page.getByText(/\d+ practice choices in this preview\./).isVisible(),
		"completion identifies the unsaved practice choices",
	);
	assert.equal(
		await page.getByText("Next cards at", { exact: false }).count(),
		0,
		"completion does not defer the shared queue behind a local batch",
	);
	console.log("Decision deck practice journey passed on a phone");
} finally {
	await browser?.close();
	await server.stop();
}
