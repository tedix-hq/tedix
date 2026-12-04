import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, someone adds a task to an epic by searching and picking
// its title, never by typing an id, and the epic lists the task by title with
// no raw ids and no sideways scrolling.
const STREAM = "/work/cases/000000b1-0000-4000-8000-000000000001";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const server = await startFixtureServer(STREAM, { shared: false });
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const width = 375;
	const search = "churn cohort";
	const page = await browser.newPage({ viewport: { width, height: 900 } });
	await page.goto(`${server.origin}${STREAM}`);
	await page
		.getByRole("heading", { name: "Maple Books delivery investigation" })
		.waitFor();
	assert.equal(await page.locator('input[placeholder*="UUID"]').count(), 0);

	await page.getByRole("combobox", { name: "Choose a Work Item" }).click();
	await page.getByRole("combobox", { name: "Find a Work Item" }).fill(search);
	await page
		.getByRole("option", { name: new RegExp(search, "i") })
		.first()
		.click();
	await page
		.getByRole("button", { name: "Add Work Item", exact: true })
		.click();
	await page
		.locator("[data-case-task]", { hasText: new RegExp(search, "i") })
		.first()
		.waitFor();

	const text = await page.locator("#os-main-content").innerText();
	assert(!UUID.test(text), `${width}: no raw ids on the page`);
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		`${width}: the page does not scroll sideways`,
	);
	await page.close();
	console.log(`epic pickers ${width}px: ok`);
} finally {
	await browser?.close();
	await server.stop();
}
