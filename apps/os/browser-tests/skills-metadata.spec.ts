import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person scans the skills list; a long tedi name and a scheduled
// workflow's plain-language cadence wrap on a 390px phone and stay on one compact
// line at 1280px, never clipped or overflowing. Both widths are kept because the
// wrapping rule differs.

const evidence = new URL(
	"../node_modules/.cache/skills-metadata/",
	import.meta.url,
).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer("/browser-tests/skills-metadata.html");
const browser = await chromium.launch({ headless: true });
const started = performance.now();
let checks = 0;
try {
	for (const [width, theme] of [
		[390, "dark"],
		[1280, "light"],
	] as const) {
		const page = await browser.newPage({ viewport: { width, height: 900 } });
		await page.goto(
			`${server.origin}/browser-tests/skills-metadata.html?theme=${theme}`,
		);
		const summary = page.locator("[data-row-summary]");
		await summary.waitFor();
		await page.evaluate(() => document.fonts.ready);
		const badge = page
			.locator('[data-kumo-component="Badge"]')
			.filter({ hasText: "Scheduled" });
		const metrics = await page.evaluate(() => {
			const summary =
				document.querySelector<HTMLElement>("[data-row-summary]")!;
			const badge = [
				...document.querySelectorAll<HTMLElement>(
					'[data-kumo-component="Badge"]',
				),
			].find((element) => element.textContent?.startsWith("Scheduled"))!;
			const measure = (element: HTMLElement) => ({
				whiteSpace: getComputedStyle(element).whiteSpace,
				height: element.getBoundingClientRect().height,
				lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
				scrollWidth: element.scrollWidth,
				width: element.clientWidth,
			});
			return {
				summary: measure(summary),
				badge: measure(badge),
				badgeText: badge.textContent?.trim() ?? "",
				overflow: document.documentElement.scrollWidth - innerWidth,
			};
		});
		assert.equal(metrics.overflow, 0, `${width}/${theme}: page overflow`);
		assert.match(
			metrics.badgeText,
			/^Scheduled · Every /,
			`${width}/${theme}: plain-language schedule cadence`,
		);
		assert.ok(
			metrics.summary.scrollWidth <= metrics.summary.width,
			`${width}/${theme}: clipped summary`,
		);
		assert.ok(
			metrics.badge.scrollWidth <= metrics.badge.width,
			`${width}/${theme}: clipped schedule`,
		);
		if (width === 390) {
			assert.equal(metrics.summary.whiteSpace, "normal");
			assert.equal(metrics.badge.whiteSpace, "normal");
			assert.ok(
				metrics.summary.height > metrics.summary.lineHeight,
				"phone summary wraps",
			);
			assert.ok(
				metrics.badge.height > metrics.badge.lineHeight * 2,
				"phone schedule wraps",
			);
		} else {
			assert.equal(metrics.badge.whiteSpace, "nowrap");
			assert.ok(
				metrics.badge.height < metrics.badge.lineHeight * 2,
				"desktop schedule stays compact",
			);
		}
		assert.ok(await badge.isVisible());
		await page.screenshot({
			path: `${evidence}/${width}-${theme}.png`,
			fullPage: true,
		});
		console.log(JSON.stringify({ width, theme, ...metrics }));
		checks++;
		await page.close();
	}
	console.log(
		`${checks} viewport/theme checks passed in ${((performance.now() - started) / 1000).toFixed(2)}s`,
	);
} finally {
	await browser.close();
	await server.stop();
}
