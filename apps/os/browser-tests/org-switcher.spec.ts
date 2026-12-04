import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, webkit, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: someone with twelve organizations opens the sidebar switcher on a
// desktop (Chromium) and a phone (WebKit); the menu fits the screen with a
// short scrolling list above a footer that stays in view. On the desktop they
// search without the field shifting, pick by arrow and Enter, see the no-match
// status, and Escape returns focus to the trigger. Row contents, clearing and
// the search filter are owned by src/components/os-workspace-switcher.test.tsx.
const fixture = "/browser-tests/org-switcher.html";
const server = await startFixtureServer(fixture);
const evidenceDir = process.env.ORG_SWITCHER_EVIDENCE_DIR;
if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

async function settled(page: Page) {
	await page.waitForFunction(
		() =>
			!document.querySelector("[data-starting-style], [data-ending-style]") &&
			document
				.getAnimations()
				.every((animation) => animation.playState !== "running"),
	);
}

const switches = (page: Page) =>
	page.evaluate(() => (window as unknown as { switches: string[] }).switches);

const visibleRows = (page: Page) =>
	page
		.locator('[role="menu"] [data-org-row]')
		.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-org-row")));

const rowCount = (page: Page, count: number) =>
	page.waitForFunction(
		(expected) =>
			document.querySelectorAll('[role="menu"] [data-org-row]').length ===
			expected,
		count,
	);

try {
	for (const [engine, width, theme] of [
		[chromium, 1280, "light"],
		[webkit, 375, "dark"],
	] as const) {
		const browser = await engine.launch();
		try {
			const label = `${engine.name()} ${width} ${theme}`;
			const context = await browser.newContext({
				viewport: { width, height: width < 800 ? 812 : 900 },
				colorScheme: theme,
				hasTouch: width < 800,
			});
			const page = await context.newPage();
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			await page.goto(`${server.origin}${fixture}?theme=${theme}`);
			const trigger = page.getByRole("button", {
				name: "Switch organization",
			});
			await trigger.waitFor();
			await page.reload();

			// Pointer: the menu opens with every organization; one still
			// setting up is disabled.
			await trigger.click();
			const menu = page.getByRole("menu");
			await menu.waitFor();
			await settled(page);
			assert.equal(
				(await visibleRows(page)).length,
				12,
				`${label}: twelve rows`,
			);
			assert.equal(
				await menu
					.locator('[data-org-row="lantern"]')
					.getAttribute("aria-disabled"),
				"true",
				`${label}: an org still setting up is disabled`,
			);

			// Fits the viewport, no sideways scroll, and the rows scroll
			// above a footer that stays in view. With a search field Base UI
			// makes the popup a dialog that holds the search box and the
			// menu list.
			const geometry = await menu.evaluate((list) => {
				const popup = list.closest<HTMLElement>('[role="dialog"]')!;
				const rows = list.querySelector<HTMLElement>('[role="group"]')!;
				const rect = popup.getBoundingClientRect();
				return {
					left: rect.left,
					right: rect.right,
					bottom: rect.bottom,
					popupOverflowX: popup.scrollWidth - popup.clientWidth,
					listScrolls: rows.scrollHeight > rows.clientHeight,
					listHeight: rows.clientHeight,
					footerBottom: list
						.querySelector('a[href="#create"]')!
						.getBoundingClientRect().bottom,
					rowsOverflowX: [
						...popup.querySelectorAll<HTMLElement>("[data-org-row]"),
					].some((row) => row.scrollWidth > row.clientWidth),
				};
			});
			assert(geometry.left >= 0, `${label}: left edge in view`);
			assert(geometry.right <= width, `${label}: right edge in view`);
			assert(
				geometry.bottom <= (width < 800 ? 812 : 900),
				`${label}: bottom in view`,
			);
			assert.equal(geometry.popupOverflowX, 0, `${label}: no overflow`);
			assert.equal(geometry.rowsOverflowX, false, `${label}: rows fit`);
			assert(geometry.listScrolls, `${label}: list scrolls`);
			assert(geometry.listHeight <= 320, `${label}: short list`);
			assert(
				geometry.footerBottom <= geometry.bottom,
				`${label}: footer stays inside the menu`,
			);
			if (evidenceDir)
				await page.screenshot({
					path: `${evidenceDir}/org-switcher-${engine.name()}-${width}-${theme}.png`,
				});

			await page.keyboard.press("Escape");
			await menu.waitFor({ state: "hidden" });
			if (width !== 1280) {
				assert.deepEqual(errors, [], `${label}: no page errors`);
				await context.close();
				continue;
			}

			// Keyboard: open, search, arrow, Enter. The fixture never
			// navigates, so Escape closes the menu after a switch.
			await trigger.focus();
			await page.keyboard.press("Enter");
			await menu.waitFor();
			const search = page.getByRole("searchbox", {
				name: "Search organizations",
			});
			await search.waitFor();
			await page.waitForFunction(
				() =>
					document.activeElement?.getAttribute("aria-label") ===
					"Search organizations",
			);
			const fieldSize = () =>
				search.evaluate((field) => {
					const { left, width, height } = field.getBoundingClientRect();
					return { left, width, height };
				});
			const emptyField = await fieldSize();
			await page.keyboard.type("juni");
			await rowCount(page, 1);
			assert.deepEqual(await visibleRows(page), ["juniper"]);
			assert.deepEqual(
				await fieldSize(),
				emptyField,
				`${label}: the clear button does not move the field`,
			);
			await page.keyboard.press("ArrowDown");
			await page.keyboard.press("Enter");
			assert.deepEqual(
				await switches(page),
				["juniper:os"],
				`${label}: Enter opens the highlighted org's OS`,
			);
			await page.keyboard.press("Escape");
			await menu.waitFor({ state: "hidden" });

			// No match says so; Escape returns focus to the trigger.
			await trigger.focus();
			await page.keyboard.press("Enter");
			await menu.waitFor();
			await page.keyboard.type("zzz");
			await page
				.getByRole("status")
				.getByText("No organizations match")
				.waitFor();
			await page.keyboard.press("Escape");
			await menu.waitFor({ state: "hidden" });
			await page.waitForFunction(
				() =>
					document.activeElement?.getAttribute("aria-label") ===
					"Switch organization",
			);
			assert.deepEqual(errors, [], `${label}: no page errors`);
			await context.close();
		} finally {
			await browser.close();
		}
	}
	console.log(
		"org switcher: 12 orgs, Chromium desktop light and WebKit phone dark",
	);
} finally {
	await server.stop();
}
