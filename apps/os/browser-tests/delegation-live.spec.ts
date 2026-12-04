import { startFixtureServer } from "./fixture-server";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

// Journey: on a phone, someone watches a delegated run; the working card shows
// its current step and elapsed time and opens its activity list, a stalled run
// warns with Stop and Stop and retry as reachable touch targets, a finished run
// folds to one line, and nothing runs past the screen. The card wording is
// covered by src/components/chat-cards.test.tsx; this checks the real CSS.
// Set DELEGATION_LIVE_EVIDENCE_DIR to save a screenshot.
const fixturePath = "/browser-tests/delegation-live.html";
const server = await startFixtureServer(fixturePath);
const evidenceDir = process.env.DELEGATION_LIVE_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

async function noOverflow(page: Page, width: number) {
	const report = await page.evaluate(() => ({
		page: document.documentElement.scrollWidth,
		clipped: Array.from(
			document.querySelectorAll<HTMLElement>("[data-fixture] *"),
		)
			.filter((node) => {
				const box = node.getBoundingClientRect();
				return box.width > 0 && box.right > window.innerWidth + 0.5;
			})
			.map((node) => node.className),
	}));
	assert(report.page <= width, `Page scrolls sideways: ${report.page}`);
	assert.deepEqual(report.clipped, [], "Nothing runs past the viewport");
}

let browser: Browser | undefined;
try {
	browser = await chromium.launch();
	// Phone width is where the card can overflow; the theme does not change it.
	const width = 375;
	const page = await browser.newPage({
		viewport: { width, height: 812 },
		hasTouch: true,
	});
	await page.goto(`${server.origin}${fixturePath}`);
	const working = page.locator('[data-fixture="working"]');
	await working.locator('[data-slot="delegation-work-card"]').waitFor();
	await page.evaluate(() => document.fonts.ready);

	// Working: plain current step and elapsed time, no placeholder bar or
	// count; a run quiet for only seconds does not mention its last activity.
	assert.equal(
		await working.locator("[data-phase]").getAttribute("data-phase"),
		"working",
	);
	await working
		.getByText("Writing the summary for this week's community threads")
		.waitFor();
	assert.equal(await working.getByText("48 of 100").count(), 0);
	assert.equal(await working.locator('[data-slot="progress"]').count(), 0);
	await working.getByText(/^Running 7m( \d\ds)?$/).waitFor();
	assert.equal(await working.getByText(/last activity/).count(), 0);
	assert.equal(await working.getByRole("button", { name: "Stop" }).count(), 0);
	await working.locator('[data-slot="delegation-activity-toggle"]').click();
	const steps = working.locator('[data-slot="delegation-activity"] li');
	await steps.first().waitFor();
	assert.deepEqual(
		await steps
			.allInnerTexts()
			.then((rows) => rows.map((row) => row.replace(/\s+/g, " ").trim())),
		[
			"Started Done",
			"Searched Community posts 9s",
			"Read Community thread 28s",
			"Writing Notes summary Running",
		],
	);

	// Stalled: one warning line, Stop and Stop and retry within reach.
	const stalled = page.locator('[data-fixture="stalled"]');
	await stalled.getByText("May be stuck", { exact: true }).waitFor();
	await stalled.getByText("No activity for 7 min. It may be stuck.").waitFor();
	for (const name of ["Stop", "Stop and retry"]) {
		const button = stalled.getByRole("button", { name, exact: true });
		await button.waitFor();
		const box = await button.boundingBox();
		assert(box && box.height >= 32, `${name} is reachable`);
	}

	// Finished: one line, duration and share of this month's credits.
	await page
		.locator('[data-fixture="finished"]')
		.getByText(
			"Community Operator finished in 8m 03s · 4% of this month's credits",
		)
		.waitFor();

	await noOverflow(page, width);
	if (evidenceDir)
		await page.screenshot({
			path: `${evidenceDir}/delegation-live-${width}.png`,
			fullPage: true,
		});
	await page.close();
	console.log("delegation live card: ok");
} finally {
	await browser?.close();
	await server.stop();
}
