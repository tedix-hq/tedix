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
				timezoneId: "UTC",
				locale: "en-US",
			});
			await page.goto(server.origin);
			await page
				.getByRole("button", { name: "Search", exact: true })
				.filter({ visible: true })
				.first()
				.click();
			const dialog = page.getByRole("dialog", { name: "Quick search" });
			const search = dialog.getByRole("combobox", {
				name: "Search OS pages and resources",
			});
			await search.fill("Cypress delivery fee");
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

			await dialog
				.getByRole("button", { name: "Filters", exact: true })
				.click();
			const pick = async (filter: string, option: string) => {
				await dialog.getByLabel(filter, { exact: true }).click();
				await page.getByRole("option", { name: option, exact: true }).click();
			};
			await pick("Finished", "This month");
			await dialog.getByText("No matches for “Cypress delivery fee”").waitFor();
			await pick("Finished", "Last year");
			await hit.waitFor();
			assert.match(
				await hit.innerText(),
				/Cypress delivery fee is already included/,
			);

			await search.fill("checkout total");
			const year = new Date().getUTCFullYear();
			const titleHit = hit.filter({
				hasText: new RegExp(
					`Created Aug 10, ${year - 2} · Done Feb 10, ${year - 1}`,
				),
			});
			await titleHit.waitFor();
			await pick("Created", "Last year");
			await dialog.getByText("No matches for “checkout total”").waitFor();
			await pick("Created", "Any time");
			await titleHit.waitFor();
			assert.equal(
				await dialog.getByText("Cypress price audit.txt").count(),
				0,
			);

			const box = await titleHit.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			assert.equal(
				await page.evaluate(
					() =>
						document.documentElement.scrollWidth <=
						document.documentElement.clientWidth,
				),
				true,
			);
			if (process.env.TEDIX_PROOF_DIR)
				await dialog.screenshot({
					path: `${process.env.TEDIX_PROOF_DIR}/quick-search-finished-${width}.png`,
				});
			await page.close();
			console.log(
				`PASS at ${width} px: Finished → Last year finds the task created two years ago; Created → Last year excludes it`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
