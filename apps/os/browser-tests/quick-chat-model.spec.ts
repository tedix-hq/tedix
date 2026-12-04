import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person on a dark-mode phone opens quick chat, opens the model menu from a 44px trigger, sees it fit the screen, closes it with Escape, picks Fast, and finds Fast still chosen after a reload.
// Menu order (Auto first, no Default) and the stored choice are unit-tested in apps/widget/src/embed/runtime-turn.test.ts.
const KEY = "tedix:model-choice:v1:demo-model-picker";
const shots = process.env.QUICK_CHAT_MODEL_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const server = await startFixtureServer("/browser-tests/quick-chat-model.html");
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const width = 375;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 844 },
		colorScheme: theme,
		reducedMotion: "reduce",
	});
	const trigger = page.getByRole("button", { name: /^Choose model:/ });
	const open = async () => {
		await page.locator(".tedix-launcher").click();
		await trigger.waitFor();
	};
	await page.goto(
		`${server.origin}/browser-tests/quick-chat-model.html?theme=${theme}`,
	);
	await page.evaluate((key) => sessionStorage.removeItem(key), KEY);
	await page.reload();
	await open();
	assert.equal(await trigger.getAttribute("aria-label"), "Choose model: Auto");
	assert.equal(await page.locator("select").count(), 0, "a menu, not a select");
	const box = await trigger.boundingBox();
	assert(
		box && box.x >= 0 && box.x + box.width <= width && box.height >= 44,
		`trigger fits with a 44px target: ${JSON.stringify(box)}`,
	);

	await trigger.click();
	const menu = page.getByRole("menu", { name: "Choose model" });
	await menu.waitFor();
	const list = await menu.boundingBox();
	assert(
		list && list.x >= 0 && list.x + list.width <= width,
		"the menu fits the phone",
	);
	if (shots)
		await page.screenshot({
			path: join(shots, `model-menu-${width}-${theme}.png`),
		});
	await page.keyboard.press("Escape");
	assert.equal(await menu.isVisible(), false, "Escape closes the menu");

	// A choice is named on the trigger and survives a reload.
	await trigger.click();
	await menu.getByRole("menuitemradio", { name: "Fast" }).click();
	assert.equal(await menu.isVisible(), false);
	assert.equal(await trigger.getAttribute("aria-label"), "Choose model: Fast");
	await page.reload();
	await open();
	assert.equal(await trigger.getAttribute("aria-label"), "Choose model: Fast");
	console.log(`PASS quick chat model menu ${width}px ${theme}`);
} finally {
	await browser?.close();
	await server.stop();
}
