import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

delete process.env.TEDIX_OS_FIXTURE_PACK;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
				reducedMotion: "reduce",
			});
			await page.goto(server.origin);
			await page
				.getByRole("button", { name: "Search", exact: true })
				.filter({ visible: true })
				.first()
				.click();
			const dialog = page.getByRole("dialog", { name: "Quick search" });
			await dialog
				.getByRole("combobox", { name: "Search OS pages and resources" })
				.fill("Cypress delivery fee");
			const hit = dialog.getByRole("option", {
				name: /Check the checkout total/,
			});
			await hit.waitFor();
			// The match says when it was written, that its task is done, and what
			// the task was recorded as replaced by. Nothing says it is current.
			const text = await hit.innerText();
			assert.match(text, /Comment [A-Z][a-z]{2} \d+/);
			assert.match(text, /Task done [A-Z][a-z]{2} \d+/);
			assert.match(text, /Replaced by “Request a new Cypress quote”/);
			assert.doesNotMatch(text, /expired|current|latest/i);
			const box = await hit.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			assert.equal(
				await page.evaluate(
					() =>
						document.documentElement.scrollWidth <=
						document.documentElement.clientWidth,
				),
				true,
			);
			await page.screenshot({
				path: `/private/var/folders/4b/bb4zb5pj6h19nx8wkxljc1p80000gn/T/opencode/quick-search-task-dates-${width}.png`,
			});
			await page.close();
			console.log(
				`PASS at ${width} px: task match shows date, state, replacement`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
