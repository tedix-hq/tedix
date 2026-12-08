import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, someone finds a project from Goals by search, sets its
// target date from the project page, sees it shown, and removes it again; a
// project without a target shows no placeholder.
const server = await startFixtureServer("/work?tab=planned&plan=goals", {
	shared: false,
});
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({ viewport: { width: 375, height: 900 } });
	// An unset target opens the current month; keep October selectable year-round.
	await page.clock.setFixedTime(new Date("2026-10-15T12:00:00Z"));
	await page.goto(`${server.origin}/work?tab=planned&plan=goals`);
	await page
		.getByRole("heading", { name: "Goals", level: 2 })
		.first()
		.waitFor();
	const rows = page.locator("[data-project-row]");
	await rows.first().waitFor();
	assert.equal(await rows.count(), 3, "every project is listed");
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
		"the project list fits the phone viewport",
	);
	await page
		.getByRole("searchbox", { name: "Search projects" })
		.fill("finance");
	await page.waitForFunction(
		() => document.querySelectorAll("[data-project-row]").length === 1,
	);
	await page.getByRole("link", { name: "Finance ops" }).click();
	assert.equal(await page.getByText("Horizon").count(), 0);
	assert.equal(await page.getByText("Not recorded").count(), 0);
	await page.getByRole("button", { name: "Set target date" }).click();
	await page.getByRole("button", { name: /October 28/ }).click();
	const set = page.getByRole("button", { name: /Target date Oct 28, 2026/ });
	await set.waitFor();
	await set.click();
	await page.getByRole("button", { name: "Remove target date" }).click();
	await page.getByRole("button", { name: "Set target date" }).waitFor();
	await page.close();
	console.log("project target date on a phone: ok");
} finally {
	await browser?.close();
	await server.stop();
}
