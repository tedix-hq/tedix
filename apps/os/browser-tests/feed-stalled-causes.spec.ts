import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a phone opens the Stalled view of Work > Activity and sees one row per repeated cause instead of day sections; opening a cause shows its records in the list and closing it folds them away, with nothing overflowing.
// The row's wording, count, project link and next step are unit-tested in src/components/stalled-cause-row.test.tsx; the grouping in src/lib/feed-timeline.test.ts.
const server = await startFixtureServer("/browser-tests/feed-deck-polish.html");
const { origin } = server;
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const { width, height, theme } = {
		width: 390,
		height: 844,
		theme: "dark",
	} as const;
	const page = await browser.newPage({
		viewport: { width, height },
		colorScheme: theme,
	});
	await page.goto(
		`${origin}/browser-tests/feed-deck-polish.html?shell&surface=feed&stalled&theme=${theme}`,
	);
	const list = page.getByRole("list", {
		name: "Stalled work, one row per cause",
	});
	await list.waitFor();
	const rows = list.locator(".ft-stalled");
	assert.equal(await rows.count(), 2, "one row per repeated cause");
	assert.equal(await page.locator(".ft-day-label").count(), 0);

	const paused = page.getByRole("article", {
		name: "Workspace file: Paused, 3 times",
	});
	await paused.waitFor();
	// A stall that happened once keeps its own record row.
	await page
		.getByRole("article", {
			name: "Supplier review — paused before finishing.",
		})
		.waitFor();

	// The repeats are counted, not listed, until someone asks for them.
	assert.equal(await page.locator("[data-focus-row]").count(), 3);
	const toggle = paused.getByRole("button", {
		name: "Show all 3 records",
	});
	await toggle.click();
	await paused.getByRole("button", { name: "Hide the records" }).waitFor();
	assert.equal(await page.locator("[data-focus-row]").count(), 6);
	await paused.getByRole("button", { name: "Hide the records" }).click();
	assert.equal(await page.locator("[data-focus-row]").count(), 3);

	assert.equal(
		await page.evaluate(
			() => document.documentElement.scrollWidth > innerWidth,
		),
		false,
		`Stalled work overflows at ${width}/${theme}`,
	);
	if (process.env.TEDIX_SCREENSHOT_DIR)
		await page.screenshot({
			path: `${process.env.TEDIX_SCREENSHOT_DIR}/stalled-${width}-${theme}.png`,
		});
	await page.close();
	console.log(
		`Stalled work ${width}x${height} ${theme}: one row per cause, expand and collapse passed`,
	);
} finally {
	await browser?.close();
	await server.stop();
}
