import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: an admin moves between Apps (installed and catalog) and Accounts
// (organization and personal) on a phone and sees the three tabs Apps, Accounts
// and Skills with the current tab and view marked; on either side of the 768px
// breakpoint the tabs stay visible, and at 767px they reach Apps and Skills by
// Tab and Enter, with Back restoring the account owner view.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/connections-area/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
let checks = 0;
try {
	const width = 375;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 900 },
		colorScheme: theme,
		reducedMotion: "reduce",
	});
	for (const [path, tab, view] of [
		["/apps", "Apps", null],
		["/explore/apps", "Apps", "Browse apps"],
		["/admin/connections", "Accounts", "Organization"],
		["/account/connections", "Accounts", "Only you"],
	] as const) {
		const label = `${path} ${width}/${theme}`;
		await page.goto(`${server.origin}${path}`);
		const subnav = page.locator("[data-capability-subnav]");
		if (view) {
			await subnav.waitFor();
			assert.equal(
				(await subnav.locator('[aria-current="page"]').innerText()).trim(),
				view,
				`${label}: current view`,
			);
		} else {
			await page
				.getByRole("link", { name: "Browse apps", exact: true })
				.waitFor();
			assert.equal(
				await subnav.count(),
				0,
				`${label}: no second navigation row`,
			);
		}
		const rail = page.locator("[data-capability-nav]");
		await rail.waitFor();
		assert.deepEqual(
			(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
			["Apps", "Accounts", "Skills"],
			`${label}: three tabs`,
		);
		assert.equal(
			(await rail.locator('[aria-current="page"]').innerText()).trim(),
			tab,
			`${label}: current tab`,
		);
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`${label}: horizontal overflow`,
		);
		await page.screenshot({
			path: `${evidence}${path.replaceAll("/", "_")}-${width}-${theme}.png`,
		});
		checks += 1;
	}
	await page.close();

	async function tabToHref(page: import("playwright").Page, href: string) {
		for (let step = 0; step < 60; step += 1) {
			await page.keyboard.press("Tab");
			const matched = await page.evaluate((target) => {
				const active = document.activeElement;
				return (
					active instanceof HTMLAnchorElement &&
					active.closest("[data-capability-nav]") !== null &&
					active.getAttribute("href") === target
				);
			}, href);
			if (matched) return;
		}
		throw new Error(`Keyboard Tab did not reach ${href} in capability nav`);
	}

	// The settings frame changes at 768px; 767px once hid these tabs.
	for (const width of [767, 768]) {
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			reducedMotion: "reduce",
		});
		await page.goto(`${server.origin}/admin/connections`);
		const rail = page.locator("[data-capability-nav]");
		const subnav = page.locator("[data-capability-subnav]");
		await rail.waitFor();
		await subnav.waitFor();
		assert.deepEqual(
			(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
			["Apps", "Accounts", "Skills"],
			`/admin/connections ${width}: capability nav links`,
		);
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Organization",
			`/admin/connections ${width}: account owner indication`,
		);
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`/admin/connections ${width}: horizontal overflow`,
		);
		await page.screenshot({
			path: `${evidence}_admin_connections-${width}.png`,
		});
		if (width === 768) {
			checks += 1;
			await page.close();
			continue;
		}

		// Apps and Skills are keyboard reachable via Tab + Enter and Back returns.
		// The URL can change before the account navigation renders its new selection.
		const currentView = subnav.locator('[aria-current="page"]');
		const organizationSelected = currentView.and(
			subnav.getByRole("link", { name: "Organization", exact: true }),
		);
		const personalSelected = currentView.and(
			subnav.getByRole("link", { name: "Only you", exact: true }),
		);
		await tabToHref(page, "/apps");
		await page.keyboard.press("Enter");
		await page.waitForURL((url) => url.pathname === "/apps");
		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await organizationSelected.waitFor();

		await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
		await tabToHref(page, "/skills");
		await page.keyboard.press("Enter");
		await page.waitForURL((url) => url.pathname === "/skills");
		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await organizationSelected.waitFor();

		// Personal route keeps capability nav, owner indication, no overflow, and Back.
		await subnav.locator('a[href="/account/connections"]').click();
		await page.waitForURL((url) => url.pathname === "/account/connections");
		await personalSelected.waitFor();
		assert.deepEqual(
			(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
			["Apps", "Accounts", "Skills"],
			`/account/connections ${width}: capability nav links`,
		);
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`/account/connections ${width}: horizontal overflow`,
		);
		await page.screenshot({
			path: `${evidence}_account_connections-${width}.png`,
		});

		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await organizationSelected.waitFor();
		checks += 2;
		await page.close();
	}
	console.log(
		`PASS: connections area ${checks} views; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
