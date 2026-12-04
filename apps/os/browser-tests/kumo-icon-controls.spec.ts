import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: icon-only Kumo buttons and the List/Grid toggle render square with
// a centred glyph at 32px for a desktop mouse, and at 44px for touch and for a
// 375px phone, where a narrow card's action also drops under its title. The
// three cases are the layouts that differ; theme and engine do not change them.
const fixture = "/browser-tests/kumo-icon-controls.html";
const evidence = new URL(
	"../node_modules/.cache/kumo-icon-controls/",
	import.meta.url,
).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer(fixture);
const browser = await chromium.launch({ headless: true });
let checks = 0;
try {
	for (const [width, touch] of [
		[1280, false],
		[1280, true],
		[375, false],
	] as const) {
		const label = `${width}${touch ? "-touch" : ""}`;
		const context = await browser.newContext({
			viewport: { width, height: 480 },
			hasTouch: touch,
			isMobile: touch,
		});
		const page = await context.newPage();
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.goto(`${server.origin}${fixture}`);
		const layout = page.getByRole("group", { name: "Layout" });
		await layout.waitFor();
		await page.evaluate(() => document.fonts.ready);
		const coarse = await page.evaluate(
			() => matchMedia("(pointer: coarse)").matches,
		);
		const target = width < 640 || coarse;

		const geometry = await page.evaluate(() =>
			[...document.querySelectorAll<HTMLElement>("[data-icon-only]")].map(
				(button) => {
					const box = button.getBoundingClientRect();
					const icon = button.querySelector("svg")!.getBoundingClientRect();
					return {
						name: button.getAttribute("aria-label"),
						width: box.width,
						height: box.height,
						dx: icon.left + icon.width / 2 - (box.left + box.width / 2),
						dy: icon.top + icon.height / 2 - (box.top + box.height / 2),
					};
				},
			),
		);
		assert.equal(geometry.length, 7, `${label}: icon-only controls`);
		for (const button of geometry) {
			assert.ok(
				Math.abs(button.dx) <= 0.5 && Math.abs(button.dy) <= 0.5,
				`${label}: ${button.name} icon is centred (${button.dx}, ${button.dy})`,
			);
			assert.equal(
				button.width,
				button.height,
				`${label}: ${button.name} is square`,
			);
			if (target)
				assert.ok(
					button.width >= 44,
					`${label}: ${button.name} keeps the 44px target (${button.width})`,
				);
		}
		const segments = geometry.filter((button) =>
			button.name?.endsWith(" view"),
		);
		for (const segment of segments)
			assert.equal(
				segment.width,
				target ? 44 : 32,
				`${label}: ${segment.name} segment size`,
			);

		// The toggle sits on the same centre line as the header action.
		const header = await page.evaluate(() => {
			const centre = (element: Element) => {
				const box = element.getBoundingClientRect();
				return box.top + box.height / 2;
			};
			const action = [
				...document.querySelectorAll('[data-fixture="header"] button'),
			].find((button) => button.textContent?.includes("New document"))!;
			return {
				action: centre(action),
				rail: centre(
					document.querySelector('[data-kumo-component="SegmentedControl"]')!,
				),
			};
		});
		assert.ok(
			Math.abs(header.action - header.rail) <= 1 || target,
			`${label}: toggle shares the header centre line`,
		);

		const stackedCardActions = await page
			.locator('[data-fixture="cards"] [data-slot="card"]')
			.evaluateAll((cards) =>
				cards.map((card) => {
					const title = card
						.querySelector('[data-slot="card-title"]')!
						.getBoundingClientRect();
					const action = card
						.querySelector('[data-slot="card-action"]')!
						.getBoundingClientRect();
					return action.top >= title.bottom;
				}),
			);
		assert.deepEqual(
			stackedCardActions,
			[true, width < 640],
			`${label}: card actions use the card's own width`,
		);

		const link = page.getByRole("button", { name: "Try again" });
		assert.equal(
			await link.evaluate((element) => getComputedStyle(element).paddingLeft),
			"0px",
			`${label}: link action is flush with its sentence`,
		);

		await page.getByRole("button", { name: "Grid view" }).click();
		assert.equal(
			await page
				.getByRole("button", { name: "Grid view" })
				.getAttribute("aria-pressed"),
			"true",
			`${label}: grid view selects`,
		);
		await page.mouse.move(0, 0);
		await page.waitForFunction(() =>
			document
				.getAnimations()
				.every((animation) => animation.playState !== "running"),
		);
		await page.screenshot({ path: `${evidence}${label}.png` });
		assert.deepEqual(errors, [], `${label}: no page errors`);
		checks++;
		await context.close();
	}
	console.log(
		`PASS: kumo icon controls ${checks} layout checks; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
