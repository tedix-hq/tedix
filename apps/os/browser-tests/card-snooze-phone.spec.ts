import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a phone in Los Angeles opens a card's Context, snoozes it until a chosen local day and time with the date picker, and the card saves that moment as the right UTC instant with nothing overflowing the screen.
const server = await startFixtureServer("/browser-tests/card-tldr.html");
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({
		viewport: { width: 390, height: 844 },
		timezoneId: "America/Los_Angeles",
	});
	await page.clock.setFixedTime(new Date("2026-12-01T14:00:00Z"));
	let submitted: unknown;
	await page.route("**/api/rpc/workInteractions/snooze", async (route) => {
		submitted = route.request().postDataJSON();
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ json: {} }),
		});
	});
	await page.goto(`${server.origin}/browser-tests/card-tldr.html?snooze=1`);
	await page.getByRole("button", { name: "Context", exact: true }).click();
	await page
		.getByText("Save a reminder; the person sends any message.", {
			exact: false,
		})
		.waitFor();
	await page.getByRole("button", { name: "Snooze…", exact: true }).click();
	await page.getByRole("button", { name: "Snooze until", exact: true }).click();
	await page.locator('td[data-day="2026-12-03"] button').click();
	await page.getByLabel("Snooze until time", { exact: true }).fill("10:30");
	await page
		.getByRole("button", { name: "Until chosen time", exact: true })
		.click();
	await page.waitForFunction(
		() => document.documentElement.dataset.snoozed === "true",
	);
	assert.equal(
		(submitted as { json?: { until?: string } } | undefined)?.json?.until,
		"2026-12-03T18:30:00.000Z",
		"snooze sends the chosen local time as a UTC instant before refreshing",
	);
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		"snooze and context fit the phone",
	);
	console.log("Card snooze on a phone passed");
} finally {
	await browser?.close();
	await server.stop();
}
