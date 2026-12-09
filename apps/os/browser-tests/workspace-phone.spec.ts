import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person uses a workspace on a phone (375 x 812); its menu opens as
// a bottom sheet with thumb-sized actions, the workspace reopens on the tab
// (Chat or Files) they left, and the browser's install offer becomes one
// "Add to Home Screen" notice that is not shown again. Nothing scrolls sideways.
const workspace = "/workspace/00000030-0000-4000-8000-000000000001";

const server = await startFixtureServer("/");
const browser = await chromium.launch({ headless: true });

try {
	const context = await browser.newContext({
		viewport: { width: 375, height: 812 },
		reducedMotion: "reduce",
		isMobile: true,
		hasTouch: true,
	});
	// Other specs rely on automation hiding the install notice; this one checks
	// the notice, so it looks like a person's browser.
	await context.addInitScript(() =>
		Object.defineProperty(Navigator.prototype, "webdriver", {
			get: () => false,
		}),
	);
	const page = await context.newPage();
	const noSidewaysScroll = async (where: string) =>
		assert.equal(
			await page.evaluate(() => document.documentElement.scrollWidth),
			375,
			`${where}: the page is exactly as wide as the phone`,
		);

	// Files, then its menu as a bottom sheet.
	await page.goto(`${server.origin}${workspace}?pane=files`, {
		waitUntil: "domcontentloaded",
	});
	await page.getByRole("button", { name: "Workspace actions" }).click();
	const menu = page.getByRole("menu");
	await menu.waitFor();
	const sheet = await menu.boundingBox();
	assert(sheet, "the menu is on screen");
	assert.equal(Math.round(sheet.x), 0, "the sheet starts at the left edge");
	assert.equal(Math.round(sheet.width), 375, "the sheet spans the phone");
	assert.equal(
		Math.round(sheet.y + sheet.height),
		812,
		"the sheet sits on the bottom edge",
	);
	for (const item of await menu.getByRole("menuitem").all()) {
		const box = await item.boundingBox();
		assert(box && box.height >= 44, "every action is at least 44px tall");
		assert(box.width >= 300, "every action spans the sheet");
	}
	await noSidewaysScroll("menu open");
	await page.keyboard.press("Escape");
	await menu.waitFor({ state: "hidden" });

	// Left on Files: a plain workspace link comes back to Files.
	await page.goto(`${server.origin}${workspace}`, {
		waitUntil: "domcontentloaded",
	});
	await page.waitForFunction(
		() =>
			document.querySelector<HTMLElement>(".canvas-surface")?.dataset
				.mobilePane === "files",
	);
	assert.match(page.url(), /pane=files/);

	// Left on Chat: a plain workspace link stays on Chat and opens no file.
	await page
		.getByRole("group", { name: "Workspace pane" })
		.getByRole("button", { name: "Chat" })
		.click();
	await page.waitForURL(/pane=chat/);
	await page.goto(`${server.origin}${workspace}`, {
		waitUntil: "domcontentloaded",
	});
	await page
		.locator(
			'.canvas-surface[data-canvas-transition="true"][data-mobile-pane="chat"]',
		)
		.waitFor();
	assert.doesNotMatch(page.url(), /workpiece=/);
	await noSidewaysScroll("chat");

	// On a phone, Return adds a line; the Send button sends.
	const composer = page.locator(".workspace-chat-composer textarea");
	await composer.click();
	await composer.pressSequentially("first line");
	await composer.press("Enter");
	await composer.pressSequentially("second line");
	assert.equal(
		await composer.inputValue(),
		"first line\nsecond line",
		"Return on a phone keyboard adds a line instead of sending",
	);

	// The iOS keyboard keeps the page as tall as it was and slides the visible
	// part down over it, so the composer must follow the visible part.
	const visible = await page.evaluate(() => {
		const viewport = window.visualViewport!;
		const height = Math.round(innerHeight * 0.55);
		const offsetTop = innerHeight - height;
		Object.defineProperty(viewport, "height", {
			configurable: true,
			get: () => height,
		});
		Object.defineProperty(viewport, "offsetTop", {
			configurable: true,
			get: () => offsetTop,
		});
		viewport.dispatchEvent(new Event("resize"));
		viewport.dispatchEvent(new Event("scroll"));
		return { top: offsetTop, bottom: offsetTop + height };
	});
	// The chat fits the visible part once the shell column has followed it.
	// The workspace renders inside the OS shell since 128e8221a5, so its
	// keyboard-aware column is `.os-main`.
	await page.waitForFunction(
		(height) =>
			Math.round(
				document.querySelector(".os-main")!.getBoundingClientRect().height,
			) === height,
		visible.bottom - visible.top,
	);
	const typing = await composer.boundingBox();
	assert(typing, "the composer is on the page");
	assert(
		typing.y >= visible.top && typing.y + typing.height <= visible.bottom,
		`the composer (${typing.y}-${typing.y + typing.height}) stays in the part above the keyboard (${visible.top}-${visible.bottom})`,
	);
	await page.evaluate(() => {
		const viewport = window.visualViewport!;
		delete (viewport as { height?: number }).height;
		delete (viewport as { offsetTop?: number }).offsetTop;
		viewport.dispatchEvent(new Event("resize"));
	});
	await composer.fill("");
	await composer.blur();

	// The browser offers to install: one notice, with an Install button.
	const offerInstall = () =>
		page.evaluate(() => {
			const event = new Event("beforeinstallprompt", { cancelable: true });
			Object.assign(event, {
				prompt: () => {
					document.documentElement.dataset.installPrompted = "true";
					return Promise.resolve();
				},
			});
			return !window.dispatchEvent(event);
		});
	assert(await offerInstall(), "the app captures the browser's install offer");
	const notice = page.getByText("Add Tedix to your Home Screen");
	await notice.waitFor();
	await page.getByRole("button", { name: "Install", exact: true }).click();
	await page.waitForFunction(
		() => document.documentElement.dataset.installPrompted === "true",
	);
	await notice.waitFor({ state: "hidden" });

	// It was shown once; a later offer on a later visit says nothing.
	await page.clock.install();
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.getByRole("group", { name: "Workspace pane" }).waitFor();
	assert(await offerInstall(), "the app captures the later install offer");
	await page.clock.fastForward(4_001);
	assert.equal(await notice.count(), 0, "the notice is not shown again");

	await context.close();
	console.log(
		"PASS workspace on a phone: sheet menu, last tab, one install notice",
	);
} finally {
	await browser.close();
	await server.stop();
}
