import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person reviews suggested changes on a document; an approved but
// unapplied suggestion shows its status beside the title on a desktop and
// wrapped below it on a narrow phone (Safari), never overlapping or widening
// the page. The two widths are the card header's two layouts (640px line).
const fixture = "/browser-tests/canvas-proposals.html";
const server = await startFixtureServer(fixture);
try {
	for (const [engine, width, theme] of [
		[webkit, 320, "dark"],
		[chromium, 1280, "light"],
	] as const) {
		const browser = await engine.launch({ headless: true });
		try {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
			});
			await page.goto(`${server.origin}${fixture}?theme=${theme}`);
			await page.getByText("Approved · not applied", { exact: true }).waitFor();
			const layout = await page
				.locator('[data-slot="card-header"]')
				.evaluate((header) => {
					const title = header
						.querySelector('[data-slot="card-title"]')!
						.getBoundingClientRect();
					const action = header
						.querySelector('[data-slot="card-action"]')!
						.getBoundingClientRect();
					return {
						title: {
							top: title.top,
							bottom: title.bottom,
							right: title.right,
						},
						action: { top: action.top, left: action.left },
						overflow: document.documentElement.scrollWidth > innerWidth,
					};
				});
			assert(
				!layout.overflow,
				`${engine.name()}/${width}/${theme}: no overflow`,
			);
			if (width >= 640) {
				assert(
					Math.abs(layout.title.top - layout.action.top) <= 1,
					"desktop title/status share a row",
				);
				assert(
					layout.action.left - layout.title.right >= 8,
					"desktop title/status have a gap",
				);
			} else
				assert(
					layout.action.top - layout.title.bottom >= 8,
					"phone status wraps below title with a gap",
				);
			await page.close();
			console.log(`PASS suggested changes ${engine.name()}/${width}/${theme}`);
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.stop();
}
