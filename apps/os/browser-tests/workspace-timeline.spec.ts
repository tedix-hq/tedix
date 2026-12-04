import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, someone opens a workspace's Work timeline; each row
// keeps its title above its dates, work that started without a schedule shows a
// dashed actual bar with its marker, nothing scrolls sideways, and the 44px
// Schedule button opens a date editor where they change and clear the start
// date from the keyboard.
const path = "/browser-tests/workspace-timeline.html";
const server = await startFixtureServer(path);
const browser = await chromium.launch({ headless: true });
const directory =
	process.env.TEDIX_BROWSER_ARTIFACTS_DIR ?? "/tmp/tedix-workspace-timeline";
await mkdir(directory, { recursive: true });
const title =
	"Review the quarterly supplier onboarding and contract renewal documents";
const started = performance.now();
try {
	const width = 390;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 900 },
		colorScheme: theme,
		timezoneId: "America/Los_Angeles",
	});
	await page.clock.setFixedTime(new Date("2026-12-01T14:00:00.000Z"));
	await page.goto(`${server.origin}${path}?theme=${theme}`);
	await page.getByRole("button", { name: "Timeline", exact: true }).click();
	const timeline = page.getByRole("region", {
		name: "Work timeline",
		exact: true,
	});
	await timeline.waitFor();
	assert.equal(
		await timeline.getByRole("link", { name: title, exact: true }).count(),
		1,
	);
	assert.equal(
		await timeline
			.getByRole("button", { name: "Schedule Archive the supplier report" })
			.count(),
		0,
	);
	assert.equal(
		await page
			.getByRole("button", {
				name: "Schedule Plan the next review",
				exact: true,
			})
			.count(),
		1,
	);
	const measurements = await timeline.evaluate((element) => ({
		overflow: element.scrollWidth - element.clientWidth,
		pageOverflow: document.documentElement.scrollWidth - innerWidth,
		rows: [...element.children].slice(1).map((row) => ({
			linkBottom: row.querySelector("a")!.getBoundingClientRect().bottom,
			dateTop: row.querySelector("p")!.getBoundingClientRect().top,
			barBorder: getComputedStyle(
				row.querySelector('[aria-hidden="true"] > div')!,
			).borderTopStyle,
			markerVisible:
				(row
					.querySelector('[aria-hidden="true"] > div > span')
					?.getBoundingClientRect().height ?? 0) > 0,
		})),
	}));
	assert(measurements.overflow <= 1, JSON.stringify(measurements));
	assert(measurements.pageOverflow <= 1, JSON.stringify(measurements));
	assert(
		await timeline
			.getByText("Planned · Oct 24 · 3 days", { exact: true })
			.isVisible(),
	);
	assert(
		await timeline
			.getByText("Actual · Nov 7 to today · Started Nov 12", { exact: true })
			.isVisible(),
	);
	assert.notEqual(measurements.rows[0]?.barBorder, "dashed");
	assert.equal(measurements.rows[2]?.barBorder, "dashed");
	assert.equal(measurements.rows[2]?.markerVisible, true);
	for (const row of measurements.rows)
		assert(row.dateTop >= row.linkBottom, JSON.stringify(row));
	const action = timeline.getByRole("button", {
		name: `Schedule ${title}`,
		exact: true,
	});
	const bounds = await action.boundingBox();
	assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
	assert(bounds.height >= 44 && bounds.width >= 44);
	await action.focus();
	await page.screenshot({
		path: `${directory}/${width}-${theme}.png`,
		fullPage: true,
	});
	await page.keyboard.press("Enter");
	await page.getByRole("dialog").waitFor();
	const start = page.getByRole("button", { name: "Start date", exact: true });
	assert.match(await start.innerText(), /Oct 24, 2026/);
	await start.click();
	await page.locator('td[data-day="2026-10-26"] button').click();
	assert.match(await start.innerText(), /Oct 26, 2026/);
	await page.getByRole("button", { name: "Clear Start date" }).click();
	assert.equal(await start.innerText(), "Choose a date");
	assert.equal(await page.locator('input[type="number"]').inputValue(), "3");
	await page.close();
	console.log(`PASS workspace timeline ${width}px ${theme}`);
} finally {
	await browser.close();
	await server.stop();
}
console.log(
	`Phone timeline in ${((performance.now() - started) / 1000).toFixed(1)}s`,
);
