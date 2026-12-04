import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a dark-mode phone opens quick chat, first with only Home and then with Home plus two allowed tedis; the "This page" chip, the 44px tedi picker and its menu of Home, Support and Sales all fit the screen.
// Who is offered, the remembered choice, its silent fallback, the no-tedi empty state and the page chip's controls are unit-tested in apps/widget/src/embed/runtime-conversations.test.ts, runtime-host.test.ts and runtime-page-tools.test.ts.
const shots = process.env.QUICK_CHAT_TARGET_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const server = await startFixtureServer(
	"/browser-tests/quick-chat-target.html",
);
let browser: Browser | undefined;

async function openChat(page: Page, scenario: string, theme: string) {
	await page.goto(
		`${server.origin}/browser-tests/quick-chat-target.html?scenario=${scenario}&theme=${theme}`,
	);
	await page.locator(".tedix-launcher").click();
	await page.locator(".tedix-panel[data-open]").waitFor();
	await page.waitForFunction(
		() =>
			document
				.querySelector("[data-tedix-widget]")
				?.shadowRoot?.querySelector(".tedix-status")
				?.getAttribute("data-state") !== "connecting",
	);
}

try {
	browser = await chromium.launch({ headless: true });
	const width = 375;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 844 },
		colorScheme: theme,
		reducedMotion: "reduce",
	});
	const snap = (name: string) =>
		shots
			? page.screenshot({
					path: join(shots, `${name}-${width}-${theme}.png`),
				})
			: Promise.resolve();
	// Home only: no picker, and the page chip fits the header row.
	await openChat(page, "home-no-tedi", theme);
	const picker = page.getByRole("button", { name: /^Choose tedi:/ });
	assert.equal(await picker.isVisible(), false, "no picker with one choice");
	const chip = page.locator(".tedix-page-chip");
	assert.equal(
		(await chip.textContent())?.trim(),
		"This page: Quick chat opening target",
	);
	const chipBox = await chip.boundingBox();
	assert(
		chipBox && chipBox.x >= 0 && chipBox.x + chipBox.width <= width,
		"the page chip fits the phone",
	);
	await snap("home-no-tedi");

	// Home plus two allowed tedis: the picker and its menu fit the phone.
	await openChat(page, "home-two", theme);
	const box = await picker.boundingBox();
	assert(
		box && box.x >= 0 && box.x + box.width <= width && box.height >= 44,
		`picker fits with a 44px target: ${JSON.stringify(box)}`,
	);
	await picker.click();
	const menu = page.getByRole("menu", { name: "Choose tedi" });
	assert.deepEqual(await menu.locator(".tedix-menu-label").allTextContents(), [
		"Home",
		"Support",
		"Sales",
	]);
	const list = await menu.boundingBox();
	assert(
		list && list.x >= 0 && list.x + list.width <= width,
		"the tedi menu fits the phone",
	);
	await snap("home-two");
	console.log(`PASS quick chat target ${width}px ${theme}`);
} finally {
	await browser?.close();
	await server.stop();
}
